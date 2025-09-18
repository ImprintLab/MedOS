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

export interface MedicalDiagnosisParams {
  conversation_file_path?: string; // optional: read report/patient data from file
  text?: string; // optional: raw report text
  output_file_path?: string; // optional: default derives from input
}

interface MedicalDiagnosisResult extends ToolResult {
  diagnosis?: string;
  confidence?: number;
  diagnosis_path?: string;
  conversation_file_path?: string;
}

async function readReportText(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath, 'utf-8');
  const trimmed = content.trim();
  // Attempt to parse JSON, fallback to raw text
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
    } catch {
      return trimmed;
    }
  }
  // Strip enclosing quotes if present
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractPatientNameFromFilename(filePath?: string): string {
  if (!filePath) return 'patient';
  const base = path.parse(filePath).name;
  const parts = base.split('_');
  const acc: string[] = [];
  for (const part of parts) {
    if ((/^\d{8}$/.test(part)) || (/^\d{6}$/.test(part))) break;
    const lower = part.toLowerCase();
    if (['report', 'conversation', 'keywords', 'grounding', 'potential', 'specialty'].includes(lower)) break;
    acc.push(part);
  }
  return acc.length > 0 ? acc.join('_') : (parts[0] || 'patient');
}

function defaultDiagnosisPath(conversationFilePath?: string): string {
  const dir = conversationFilePath ? path.parse(conversationFilePath).dir : process.cwd();
  const name = extractPatientNameFromFilename(conversationFilePath);
  return path.join(dir, `${name}_diagnosis.txt`);
}

function parseDiagnosisConfidence(raw: string): { diagnosis: string; confidence: number } {
  let diagnosis = raw.replace(/["']/g, '').trim();
  let confidence = 5;
  if (raw.includes(',')) {
    const [d, c] = raw.split(',', 1).concat(raw.substring(raw.indexOf(',') + 1));
    diagnosis = (d || '').replace(/["']/g, '').trim();
    const digits = (c || '').match(/\d+/);
    if (digits) {
      confidence = Math.max(1, Math.min(10, Number(digits[0])));
    }
  } else {
    const digits = raw.match(/\b(\d{1,2})\b/);
    if (digits) confidence = Math.max(1, Math.min(10, Number(digits[1])));
  }
  return { diagnosis: diagnosis || 'Unspecified', confidence };
}

class MedicalDiagnosisInvocation extends BaseToolInvocation<
  MedicalDiagnosisParams,
  MedicalDiagnosisResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalDiagnosisParams,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    const locs: ToolLocation[] = [];
    if (this.params.conversation_file_path)
      locs.push({ path: this.params.conversation_file_path });
    if (this.params.output_file_path) locs.push({ path: this.params.output_file_path });
    return locs;
  }

  override getDescription(): string {
    return 'Analyze medical text/report to produce the most likely diagnosis with a 1–10 confidence score, display it, and save it.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false;
  }

  async execute(signal?: AbortSignal): Promise<MedicalDiagnosisResult> {
    try {
      const inputFile = this.params.conversation_file_path;
      const rawText = (this.params.text || '').trim();
      const reportText = rawText
        ? rawText
        : inputFile
        ? await readReportText(inputFile)
        : '';
      if (!reportText) {
        throw new Error('Provide either `text` or `conversation_file_path`.');
      }

      const prompt = `Analyze the following medical report and provide:\n1. The most likely disease or diagnosis\n2. Your confidence level in this diagnosis (scale 1-10)\n\nMedical Report:\n${reportText}\n\nCONFIDENCE SCORING GUIDELINES (1-10) - USE THE FULL RANGE:\n- 1-2: Very low confidence - symptoms extremely vague, many possible causes, insufficient information\n- 3-4: Low confidence - symptoms point to several differential diagnoses, needs more investigation\n- 5-6: Moderate confidence - reasonable clinical suspicion with some supporting evidence\n- 7-8: High confidence - strong clinical evidence supports diagnosis, limited alternatives likely\n- 9-10: Very high confidence - diagnostic criteria clearly met, pathognomonic signs present, or definitive test confirmation\n\nIMPORTANT: Respond in EXACTLY this format:\n[Diagnosis], [Confidence_Number]\nExample: "Acute Myocardial Infarction, 8"`;

      const gemini = this.config.getGeminiClient();
      const abort = signal ?? new AbortController().signal;
      const response = await gemini.generateContent(
        [{ role: 'user', parts: [{ text: prompt }] }],
        {},
        abort,
      );
      const raw = (getResponseText(response) || '').trim();
      const { diagnosis, confidence } = parseDiagnosisConfidence(raw);

      const outPath =
        this.params.output_file_path || defaultDiagnosisPath(inputFile);
      const line = `${diagnosis}, ${confidence}`;
      try {
        // Append if exists, else create
        let prefix = '';
        try {
          await fs.stat(outPath);
          prefix = '\n';
        } catch {}
        await fs.writeFile(outPath, prefix + line, { encoding: 'utf-8', flag: 'a' });
      } catch {}

      const md = `# Final Diagnosis\n\n- Diagnosis: **${diagnosis}**\n- Confidence: **${confidence}/10**\n\n_Saved to: ${outPath}_`;

      return {
        llmContent: JSON.stringify({
          success: true,
          diagnosis,
          confidence,
          diagnosis_path: outPath,
          conversation_file_path: inputFile,
        }),
        returnDisplay: md,
        diagnosis,
        confidence,
        diagnosis_path: outPath,
        conversation_file_path: inputFile,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: `Error generating diagnosis: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalDiagnosisTool extends BaseDeclarativeTool<
  MedicalDiagnosisParams,
  MedicalDiagnosisResult
> {
  static readonly Name: string = 'medical_diagnosis';

  constructor(private readonly config: Config) {
    super(
      MedicalDiagnosisTool.Name,
      'MedicalDiagnosis',
      'Generates the most likely diagnosis with a 1–10 confidence score from either raw text or a medical report file, shows it to the user, and saves the result.\n\nWhen to use:\n- When the user requests a diagnosis result or you have sufficient information to propose one.\n- When wrapping up/finishing a medical session with a diagnosis summary.\n- Accepts either `text` or `conversation_file_path` as input.\n- The result is shown to the user and saved to a sidecar file.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Absolute path to the report/patient data file. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description:
              'Raw medical report text to analyze. Optional if `conversation_file_path` is provided.',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit output path. If omitted, defaults to <patient_name>_diagnosis.txt next to the input (or in CWD).',
          },
        },
        required: [],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: MedicalDiagnosisParams,
  ): string | null {
    const hasFile = !!(
      params.conversation_file_path && params.conversation_file_path.trim() !== ''
    );
    const hasText = !!(params.text && params.text.trim() !== '');
    if (!hasFile && !hasText) {
      return 'Provide either `text` or `conversation_file_path`.';
    }
    return null;
  }

  protected createInvocation(
    params: MedicalDiagnosisParams,
  ): ToolInvocation<MedicalDiagnosisParams, MedicalDiagnosisResult> {
    return new MedicalDiagnosisInvocation(this.config, params);
  }
}

