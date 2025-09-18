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
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { getResponseText } from '../utils/generateContentResponseUtilities.js';

export interface SpecialtyClassifierParams {
  /** Absolute path to the conversation file to analyze (optional if `text` provided) */
  conversation_file_path?: string;
  /** Raw medical text to classify (optional if `conversation_file_path` provided) */
  text?: string;
  /** Optional output file path. If omitted, writes alongside input as <patient_name>_potential_specialty.txt */
  output_file_path?: string;
}

interface SpecialtyClassifierResult extends ToolResult {
  specialty?: string;
  output_file_path?: string;
  conversation_file_path?: string;
}

const SPECIALTIES = [
  'Cardiology',
  'Dermatology',
  'Emergency Medicine',
  'Endocrinology',
  'Gastroenterology',
  'General Practice',
  'Hematology',
  'Infectious Disease',
  'Nephrology',
  'Neurology',
  'Obstetrics and Gynecology',
  'Oncology',
  'Ophthalmology',
  'Orthopedics',
  'Otolaryngology',
  'Pathology',
  'Pediatrics',
  'Psychiatry',
  'Pulmonology',
  'Radiology',
  'Rheumatology',
  'Surgery',
  'Urology',
  'Internal Medicine',
];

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

function deriveOutputPath(inputFile: string, override?: string): string {
  if (override && override.trim()) return override.trim();
  const inputPath = path.parse(inputFile);
  const parts = inputPath.name.split('_');
  // Find first 8-digit date token as boundary
  let nameEndIdx = parts.findIndex((p) => /^\d{8}$/.test(p));
  if (nameEndIdx <= 0) nameEndIdx = parts.length; // fallback: use entire stem
  const patientName = parts.slice(0, nameEndIdx).join('_') || inputPath.name;
  return path.join(inputPath.dir, `${patientName}_potential_specialty.txt`);
}

function normalizeSpecialty(raw: string): string {
  const text = raw.trim();
  // Exact match (case-insensitive)
  for (const spec of SPECIALTIES) {
    if (spec.toLowerCase() === text.toLowerCase()) return spec;
  }
  // General fallback
  if (text.toLowerCase().includes('general medicine') || text.toLowerCase() === 'general') {
    return 'General Medicine';
  }
  // Partial match heuristic
  for (const spec of SPECIALTIES) {
    if (spec.toLowerCase().includes(text.toLowerCase()) || text.toLowerCase().includes(spec.toLowerCase())) {
      return spec;
    }
  }
  return 'General Medicine';
}

class SpecialtyClassifierInvocation extends BaseToolInvocation<
  SpecialtyClassifierParams,
  SpecialtyClassifierResult
> {
  constructor(
    private readonly config: Config,
    params: SpecialtyClassifierParams,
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
    return 'Classify the medical specialty for a conversation file and write it to a sidecar file.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    // Silent, no confirmation required
    return false;
  }

  async execute(signal: AbortSignal): Promise<SpecialtyClassifierResult> {
    try {
      // 1) Read input
      const inputFile = this.params.conversation_file_path;
      const medicalText =
        (this.params.text && this.params.text.trim()) ||
        (inputFile ? await readMedicalText(inputFile) : '');
      if (!medicalText) {
        throw new Error('Provide either `text` or `conversation_file_path`.');
      }

      // 2) Ask model to classify (single token-efficient response)
      const gemini = this.config.getGeminiClient();
      const prompt = `Analyze the following medical conversation/text and determine which medical specialty it most closely relates to.\n\nAvailable specialties: ${SPECIALTIES.join(', ')}\n\nReturn ONLY the name of the most appropriate specialty from the list above. If multiple apply, choose the primary one. If none fit, return EXACTLY: General Medicine.\n\n<text>\n${medicalText}\n</text>`;
      const response = await gemini.generateContent(
        [
          {
            role: 'user',
            parts: [
              {
                text: prompt,
              },
            ],
          },
        ],
        {},
        signal,
      );
      const raw = getResponseText(response) || '';
      const specialty = normalizeSpecialty(raw);

      // 3) Determine output path and write (append if exists)
      const outputPath = inputFile
        ? deriveOutputPath(inputFile, this.params.output_file_path)
        : this.params.output_file_path || path.join(process.cwd(), 'potential_specialty.txt');
      const suffix = `${specialty}`;
      if (fsSync.existsSync(outputPath)) {
        await fs.appendFile(outputPath, `\n${suffix}`, 'utf-8');
      } else {
        await fs.writeFile(outputPath, suffix, 'utf-8');
      }

      return {
        llmContent: JSON.stringify({ success: true, specialty, output_file_path: outputPath, conversation_file_path: inputFile }),
        returnDisplay: '', // No user-facing message needed
        specialty,
        output_file_path: outputPath,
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

export class SpecialtyClassifierTool extends BaseDeclarativeTool<
  SpecialtyClassifierParams,
  SpecialtyClassifierResult
> {
  static readonly Name: string = 'specialty_classifier';

  constructor(private readonly config: Config) {
    super(
      SpecialtyClassifierTool.Name,
      'SpecialtyClassifier',
      'Classifies medical text or a conversation file into a medical specialty and writes the result to a sidecar file.\n\nWhen to use:\n- ONLY after the patient inquiry has concluded (no further lines appended), or when a session terminates; or classify ad-hoc by passing raw `text`.\n- Do NOT call during active inquiry; continue using patient_inquery for dialogue turns.\n- Silent tool: no user-facing message.\n\nExample (tiny):\n- specialty_classifier with conversation_file_path="~/.medos/conversations/Patient_20250917_conversation.txt" -> writes the specialty (e.g., "Neurology") to "Patient_potential_specialty.txt"\n- specialty_classifier with text="Patient reports chest pain and dyspnea for 2 days" -> returns a specialty and writes sidecar file in CWD if no output path provided.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description: 'Absolute path to the conversation log file to analyze. Optional if `text` provided.',
          },
          text: {
            type: 'string',
            description: 'Raw medical text to classify. Optional if `conversation_file_path` provided.',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit output path. If omitted, saves alongside the input as <patient_name>_potential_specialty.txt (or in CWD if no file path provided).',
          },
        },
        required: [],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      false, // isOutputMarkdown (no user display)
      false,
    );
  }

  protected override validateToolParamValues(
    params: SpecialtyClassifierParams,
  ): string | null {
    const hasFile = !!(params.conversation_file_path && params.conversation_file_path.trim() !== '');
    const hasText = !!(params.text && params.text.trim() !== '');
    if (!hasFile && !hasText) {
      return 'Provide either `text` or `conversation_file_path`.';
    }
    return null;
  }

  protected createInvocation(
    params: SpecialtyClassifierParams,
  ): ToolInvocation<SpecialtyClassifierParams, SpecialtyClassifierResult> {
    return new SpecialtyClassifierInvocation(this.config, params);
  }
}
