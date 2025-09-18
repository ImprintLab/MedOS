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

export interface MedicalMedicationParams {
  conversation_file_path?: string; // Optional file with medical report
  text?: string; // Optional raw medical report text
  current_diagnosis?: string; // Required for better recommendations
  output_file_path?: string; // Optional explicit output path
}

interface MedicalMedicationResult extends ToolResult {
  suggestions_path?: string;
  conversation_file_path?: string;
}

async function readInputText(filePath?: string, text?: string): Promise<string> {
  const t = (text || '').trim();
  if (t) return t;
  if (filePath && filePath.trim()) {
    const content = await fs.readFile(filePath, 'utf-8');
    const trimmed = content.trim();
    // attempt to parse JSON but gracefully fallback
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
      } catch {
        return trimmed;
      }
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
    return trimmed;
  }
  throw new Error('Provide either `text` or `conversation_file_path`.');
}

function extractPatientNameFromFilename(filePath?: string): string {
  if (!filePath) return 'patient';
  const base = path.parse(filePath).name;
  const parts = base.split('_');
  const acc: string[] = [];
  for (const part of parts) {
    if ((/^\d{8}$/.test(part)) || (/^\d{6}$/.test(part))) break; // timestamp parts
    const lower = part.toLowerCase();
    if (['report', 'conversation', 'keywords', 'grounding', 'potential', 'specialty', 'diagnosis'].includes(lower)) break;
    acc.push(part);
  }
  return acc.length > 0 ? acc.join('_') : (parts[0] || 'patient');
}

function defaultOutputPath(conversationFilePath?: string): string {
  const dir = conversationFilePath ? path.parse(conversationFilePath).dir : process.cwd();
  const name = extractPatientNameFromFilename(conversationFilePath);
  return path.join(dir, `${name}_medication.txt`);
}

class MedicalMedicationInvocation extends BaseToolInvocation<
  MedicalMedicationParams,
  MedicalMedicationResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalMedicationParams,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    const locs: ToolLocation[] = [];
    if (this.params.conversation_file_path)
      locs.push({ path: this.params.conversation_file_path });
    if (this.params.output_file_path)
      locs.push({ path: this.params.output_file_path });
    return locs;
  }

  override getDescription(): string {
    return 'Suggest evidence-informed medications (with basic dosing guidance and cautions) based on a diagnosis and report; display and save.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false;
  }

  async execute(signal?: AbortSignal): Promise<MedicalMedicationResult> {
    try {
      const inputFile = this.params.conversation_file_path;
      const report = await readInputText(inputFile, this.params.text);
      const dx = (this.params.current_diagnosis || '').trim();

      const contextDx = dx
        ? `Current (suspected) diagnosis: ${dx}\n\n`
        : '';

      const prompt = `${contextDx}Patient report:\n${report}\n\nTask: Recommend appropriate medications with brief dosing guidance and key cautions/contraindications for this context. If multiple first-line options exist, list the top 2–4, prioritize safety, and note adjustments for kidney/liver impairment when relevant.\n\nOutput format (3–8 bullets):\n- Medication (dose, frequency, duration) — Rationale / key cautions`;

      const gemini = this.config.getGeminiClient();
      const abort = signal ?? new AbortController().signal;
      const response = await gemini.generateContent(
        [{ role: 'user', parts: [{ text: prompt }] }],
        {},
        abort,
      );
      const suggestions = (getResponseText(response) || '').trim();

      const outPath = this.params.output_file_path || defaultOutputPath(inputFile);
      try {
        let prefix = '';
        try {
          await fs.stat(outPath);
          prefix = '\n';
        } catch {}
        await fs.writeFile(outPath, prefix + suggestions, { encoding: 'utf-8', flag: 'a' });
      } catch {}

      const md = `# Medication Recommendations\n\n${suggestions}\n\n_Saved to: ${outPath}_`;

      return {
        llmContent: JSON.stringify({
          success: true,
          suggestions_path: outPath,
          conversation_file_path: inputFile,
        }),
        returnDisplay: md,
        suggestions_path: outPath,
        conversation_file_path: inputFile,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: `Error generating medication suggestions: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalMedicationTool extends BaseDeclarativeTool<
  MedicalMedicationParams,
  MedicalMedicationResult
> {
  static readonly Name: string = 'medical_medication';

  constructor(private readonly config: Config) {
    super(
      MedicalMedicationTool.Name,
      'MedicalMedication',
      'Suggests appropriate medications based on a diagnosis and medical report (file or text), displays them to the user, and saves to a file.\n\nWhen to use:\n- When the user asks for recommended medicine.\n- After medical diagnosis is available and you want to propose treatment options.\n- Input can be either `text` or `conversation_file_path`; include `current_diagnosis` if known.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Path to the medical report file. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description: 'Raw medical report text. Optional if `conversation_file_path` is provided.',
          },
          current_diagnosis: {
            type: 'string',
            description: 'Current or suspected diagnosis to tailor medication suggestions.',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit output path. Defaults to <patient_name>_medication.txt next to input (or in CWD).',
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
    params: MedicalMedicationParams,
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
    params: MedicalMedicationParams,
  ): ToolInvocation<MedicalMedicationParams, MedicalMedicationResult> {
    return new MedicalMedicationInvocation(this.config, params);
  }
}

