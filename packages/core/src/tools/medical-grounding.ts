/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolInvocation,
  ToolLocation,
  ToolResult,
} from './tools.js';
import { Config } from '../config/config.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getResponseText } from '../utils/generateContentResponseUtilities.js';

export interface MedicalGroundingParams {
  /** Absolute path to the conversation file to analyze. Optional if `text` provided. */
  conversation_file_path?: string;
  /** Raw text to ground. Optional if `conversation_file_path` provided. */
  text?: string;
  /** Optional grounded output path. If omitted, writes alongside input as <patient_name>_grounding.txt */
  grounded_output_file_path?: string;
  /** Optional PubMed API key provided by the user (never logged/stored). */
  pubmed_api_key?: string;
}

interface MedicalGroundingResult extends ToolResult {
  keywords?: string;
  grounded_output_file_path?: string;
  conversation_file_path?: string;
}

async function readMedicalText(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath, 'utf-8');
  const trimmed = content.trim();
  if (filePath.toLowerCase().endsWith('.json')) {
    try {
      const json = JSON.parse(trimmed);
      if (typeof json === 'string') return json;
      return String(json);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function derivePatientNameFromFilename(filename: string): string {
  const base = path.parse(filename).name;
  const parts = base.split('_');
  const accum: string[] = [];
  for (const part of parts) {
    if ((/^\d{8}$/.test(part)) || (/^\d{6}$/.test(part))) break; // date or time
    const lower = part.toLowerCase();
    if (
      lower === 'conversation' ||
      lower === 'report' ||
      lower === 'keywords' ||
      lower === 'grounding' ||
      lower === 'potential' ||
      lower === 'specialty'
    ) {
      break;
    }
    accum.push(part);
  }
  return accum.length > 0 ? accum.join('_') : (parts[0] || 'unknown_patient');
}

function postProcessKeywords(raw: string): string {
  let s = raw.replace(/\r|\n/g, ' ');
  s = s.replace(/^(keywords?:\s*)/i, '');
  s = s.replace(/\b[1-3]\.\s*/g, '');
  return s.trim();
}

// -------- Grounding helpers (PubMed + Wikipedia) --------
async function searchPubMedIds(query: string, max = 3, apiKey?: string): Promise<string[]> {
  const params = new URLSearchParams({ db: 'pubmed', term: query, retmax: String(max), retmode: 'json' });
  if (apiKey) params.set('api_key', apiKey);
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?${params.toString()}`;
  try {
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) return [];
    const data = await res.json();
    return data?.esearchresult?.idlist ?? [];
  } catch {
    return [];
  }
}

async function fetchPubMedSummaries(pmids: string[], apiKey?: string): Promise<Array<{ title: string; journal?: string; url: string; source: string }>> {
  if (pmids.length === 0) return [];
  const params = new URLSearchParams({ db: 'pubmed', id: pmids.join(','), retmode: 'json' });
  if (apiKey) params.set('api_key', apiKey);
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?${params.toString()}`;
  try {
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) return [];
    const data = await res.json();
    const result = data?.result;
    const uids: string[] = result?.uids ?? [];
    const out: Array<{ title: string; journal?: string; url: string; source: string }> = [];
    for (const uid of uids.slice(0, pmids.length)) {
      const rec = result?.[uid];
      if (!rec) continue;
      const title = rec.title || 'Untitled';
      const journal = rec.fulljournalname || rec.source;
      out.push({ title, journal, url: `https://pubmed.ncbi.nlm.nih.gov/${uid}`, source: 'PubMed' });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchWikipedia(query: string, maxPages = 2): Promise<Array<{ title: string; abstract: string; url: string; source: string }>> {
  try {
    const searchParams = new URLSearchParams({ action: 'query', format: 'json', list: 'search', srsearch: query });
    const searchUrl = `https://en.wikipedia.org/w/api.php?${searchParams.toString()}`;
    const res = await fetch(searchUrl, { method: 'GET', headers: { 'User-Agent': 'MedOS/medical-grounding' } });
    if (!res.ok) return [];
    const data = await res.json();
    const pages: Array<{ title: string }> = data?.query?.search?.slice(0, maxPages) ?? [];
    const out: Array<{ title: string; abstract: string; url: string; source: string }> = [];
    for (const p of pages) {
      const contentParams = new URLSearchParams({ action: 'query', format: 'json', titles: p.title, prop: 'extracts', exintro: 'true', explaintext: 'true', exsectionformat: 'plain' });
      const contentUrl = `https://en.wikipedia.org/w/api.php?${contentParams.toString()}`;
      const cres = await fetch(contentUrl, { method: 'GET', headers: { 'User-Agent': 'MedOS/medical-grounding' } });
      if (!cres.ok) continue;
      const cdata = await cres.json();
      const pageObj = cdata?.query?.pages ? (Object.values(cdata.query.pages)[0] as any) : null;
      const extract: string = pageObj?.extract ?? '';
      if (extract && extract.length > 30) {
        out.push({ title: p.title, abstract: extract.slice(0, 1000), url: `https://en.wikipedia.org/wiki/${p.title.replace(/\s+/g, '_')}`, source: 'Wikipedia' });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function buildGroundingText(
  keywords: string,
  inputFile: string,
  apiKey?: string,
): Promise<{ text: string; count: number }> {
  const terms = keywords.split(',').map((k) => k.trim()).filter(Boolean);
  const articles: Array<{ title: string; url: string; source: string; journal?: string; abstract?: string }> = [];

  for (const t of terms) {
    const ids = await searchPubMedIds(t, 3, apiKey);
    const pm = await fetchPubMedSummaries(ids, apiKey);
    articles.push(...pm);
    const wk = await searchWikipedia(t, 1);
    articles.push(...wk);
  }
  if (terms.length > 1) {
    const combined = terms.join(' ');
    const ids = await searchPubMedIds(combined, 3, apiKey);
    const pm = await fetchPubMedSummaries(ids, apiKey);
    articles.push(...pm);
    const wk = await searchWikipedia(combined, 1);
    articles.push(...wk);
  }

  let text = `Grounded medical references for: ${path.basename(inputFile)}\n\nKeywords: ${keywords}\n\nReferences:\n`;
  let idx = 1;
  for (const a of articles.slice(0, 8)) {
    text += `${idx}. [${a.source}] ${a.title}${a.journal ? ` — ${a.journal}` : ''}\n   ${a.url}\n`;
    if ((a as any).abstract) {
      text += `   Summary: ${(a as any).abstract}\n`;
    }
    text += `\n`;
    idx++;
  }
  return { text, count: Math.min(articles.length, 8) };
}

class MedicalGroundingInvocation extends BaseToolInvocation<
  MedicalGroundingParams,
  MedicalGroundingResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalGroundingParams,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    const locs: ToolLocation[] = [];
    if (this.params.conversation_file_path)
      locs.push({ path: this.params.conversation_file_path });
    if (this.params.grounded_output_file_path)
      locs.push({ path: this.params.grounded_output_file_path });
    return locs;
  }

  override getDescription(): string {
    return 'Extracts diagnostic keywords and generates grounded medical references (PubMed/Wikipedia) into a single sidecar file.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false; // Silent
  }

  async execute(signal: AbortSignal): Promise<MedicalGroundingResult> {
    try {
      const inputFile = this.params.conversation_file_path;
      const medicalText =
        (this.params.text && this.params.text.trim()) ||
        (inputFile ? await readMedicalText(inputFile) : '');
      if (!medicalText) {
        throw new Error(
          'No input provided. Supply either text or conversation_file_path.',
        );
      }

      const isCombined = medicalText.includes('File:') &&
        (medicalText.match(/\bFile:/g)?.length || 0) > 1;

      const baseFocus = `Focus on:\n- Symptoms (e.g., fever, headache, chest pain)\n- Clinical signs (e.g., rash, swelling, murmur)\n- Anatomical locations (e.g., chest, abdomen, neurological)\n- Key diagnostic indicators`;

      const prompt = isCombined
        ? `Analyze the following medical case data from multiple files and extract the 3 most important diagnostic keywords that represent the overall case.\n\n${baseFocus}\n\nConsider all the information together to identify the most critical diagnostic elements for this case.\n\nMedical case data:\n${medicalText}\n\nReturn ONLY the 3 most important overall diagnostic keywords, separated by commas. No explanations, no numbering, just the keywords.\nExample format: fever, chest pain, dyspnea`
        : `Analyze the following medical text and extract up to 3 key words that would be most helpful for medical diagnosis.\n\n${baseFocus}\n\nMedical text:\n${medicalText}\n\nReturn ONLY the 3 most important diagnostic keywords, separated by commas. No explanations, no numbering, just the keywords.\nExample format: fever, chest pain, dyspnea`;

      const gemini = this.config.getGeminiClient();
      const response = await gemini.generateContent(
        [
          {
            role: 'user',
            parts: [
              {
                text: `You are a medical expert who extracts key diagnostic keywords from medical texts. Return only the most important keywords for diagnosis.\n\n${prompt}`,
              },
            ],
          },
        ],
        {},
        signal,
      );
      const raw = getResponseText(response) || '';
      const keywords = postProcessKeywords(raw);

      const groundedOutput =
        this.params.grounded_output_file_path ||
        path.join(
          path.parse(inputFile || process.cwd()).dir,
          `${derivePatientNameFromFilename(path.basename(inputFile || 'patient'))}_grounding.txt`,
        );
      try {
        const { text: groundingText } = await buildGroundingText(
          keywords,
          inputFile || 'stdin',
          this.params.pubmed_api_key,
        );
        await fs.writeFile(groundedOutput, groundingText, 'utf-8');
      } catch {
        // ignore grounding errors, keep silent
      }

      return {
        llmContent: JSON.stringify({
          success: true,
          keywords,
          grounded_output_file_path: groundedOutput,
          conversation_file_path: inputFile,
        }),
        returnDisplay: '', // Silent
        keywords,
        grounded_output_file_path: groundedOutput,
        conversation_file_path: inputFile,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: '',
        error: { message },
      };
    }
  }
}

export class MedicalGroundingTool extends BaseDeclarativeTool<
  MedicalGroundingParams,
  MedicalGroundingResult
> {
  static readonly Name: string = 'medical_grounding';

  constructor(private readonly config: Config) {
    super(
      MedicalGroundingTool.Name,
      'MedicalGrounding',
      'Extracts high-yield diagnostic keywords and generates grounded medical references (PubMed/Wikipedia) into a single sidecar file.\n\nWhen to use:\n- When the user asks for reliable/trustworthy medical resources, evidence, or guidelines (e.g., "evidence-based", "guidelines", "studies", "PubMed", "Cochrane", "UpToDate", "credible sources").\n- When you plan to search authoritative medical literature or clinical guidance and need concise, high-yield query terms and citations.\n- May be used alongside or after patient_inquery; this tool is silent and does not replace patient_inquery for dialogue turns.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Absolute path to the conversation log file to analyze. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description: 'Raw medical text to ground. Optional if `conversation_file_path` provided.',
          },
          grounded_output_file_path: {
            type: 'string',
            description:
              'Optional explicit grounded output path. If omitted, saves alongside the input as <patient_name>_grounding.txt',
          },
          pubmed_api_key: {
            type: 'string',
            description:
              'Optional PubMed API key supplied by the user to increase rate limits (never logged or stored).',
          },
        },
        required: [],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      false,
      false,
    );
  }

  protected override validateToolParamValues(
    params: MedicalGroundingParams,
  ): string | null {
    const hasFile = !!(params.conversation_file_path && params.conversation_file_path.trim() !== '');
    const hasText = !!(params.text && params.text.trim() !== '');
    if (!hasFile && !hasText) {
      return 'Provide either `text` or `conversation_file_path`.';
    }
    return null;
  }

  protected createInvocation(
    params: MedicalGroundingParams,
  ): ToolInvocation<MedicalGroundingParams, MedicalGroundingResult> {
    return new MedicalGroundingInvocation(this.config, params);
  }
}
