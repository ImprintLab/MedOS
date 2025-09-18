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

export interface MedicalReportEditorParams {
  previous_report_file_path?: string; // optional prior report file
  previous_report_text?: string; // optional prior report raw text
  new_info_file_path?: string; // optional new info/test results file
  new_info_text?: string; // optional new info raw text
  grounding_file_path?: string; // optional supporting context
  output_report_path?: string; // optional updated report path
  output_explanation_path?: string; // optional explanation path
}

interface MedicalReportEditorResult extends ToolResult {
  updated_report_path?: string;
  explanation_path?: string;
  previous_report_file_path?: string;
  new_info_file_path?: string;
}

async function readTextMaybeJson(filePath?: string): Promise<string | null> {
  if (!filePath) return null;
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const trimmed = content.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed = JSON.parse(trimmed);
        return typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
      } catch {
        return trimmed;
      }
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
    return trimmed;
  } catch {
    return null;
  }
}

function extractPatientNameFromFilename(filePath?: string): string {
  if (!filePath) return 'patient';
  const base = path.parse(filePath).name;
  const parts = base.split('_');
  const acc: string[] = [];
  for (const part of parts) {
    if ((/^\d{8}$/.test(part)) || (/^\d{6}$/.test(part))) break;
    const lower = part.toLowerCase();
    if (['report', 'conversation', 'keywords', 'grounding', 'potential', 'specialty', 'diagnosis'].includes(lower)) break;
    acc.push(part);
  }
  return acc.length > 0 ? acc.join('_') : (parts[0] || 'patient');
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    d.getFullYear().toString() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '_' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

class MedicalReportEditorInvocation extends BaseToolInvocation<
  MedicalReportEditorParams,
  MedicalReportEditorResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalReportEditorParams,
  ) {
    super(params);
  }

  override toolLocations(): ToolLocation[] {
    const locs: ToolLocation[] = [];
    if (this.params.previous_report_file_path)
      locs.push({ path: this.params.previous_report_file_path });
    if (this.params.new_info_file_path)
      locs.push({ path: this.params.new_info_file_path });
    if (this.params.grounding_file_path)
      locs.push({ path: this.params.grounding_file_path });
    if (this.params.output_report_path)
      locs.push({ path: this.params.output_report_path });
    if (this.params.output_explanation_path)
      locs.push({ path: this.params.output_explanation_path });
    return locs;
  }

  override getDescription(): string {
    return 'Edit and update a prior medical report with new information, producing an updated 7-section report and a clear explanation of changes. Displays both and saves them.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false;
  }

  private buildPrompt(
    previous: string,
    newInfo: string,
    grounding?: string | null,
  ): string {
    const fmt = (s: string | null | undefined) => (s ?? '').toString();
    let prompt = `You are an expert medical assistant. Your task is to edit and restructure a medical report based on new information, conforming to a strict 7-section template.\n\n**Previous Medical Report:**\n---\n${fmt(previous)}\n---\n\n**New Patient Information:**\n---\n${fmt(newInfo)}\n---\n`;
    if (grounding && grounding.trim()) {
      prompt += `\n**New Grounding Information (for context only):**\n---\n${fmt(grounding)}\n---\n`;
    }
    prompt += `\n**Instructions:**\n1. Carefully review the Previous Medical Report and the New Patient Information (and grounding if provided).\n2. Generate a new, comprehensive medical report that integrates all available information.\n3. The new report MUST follow a strict 7-section template with EXACT headings and EXACTLY 50 '=' between sections.\n4. Preserve the original patient name from the previous medical report.\n5. Use the grounding info only as supporting context.\n6. Provide a detailed explanation of the changes you made and why.\n\n**Output Format:**\nReturn a JSON object with two keys:\n- "updated_report": The full text of the updated medical report\n- "explanation": The detailed explanation of the changes\n`;
    return prompt;
  }

  async execute(signal?: AbortSignal): Promise<MedicalReportEditorResult> {
    try {
      const prevText =
        (this.params.previous_report_text || '').trim() ||
        (await readTextMaybeJson(this.params.previous_report_file_path)) ||
        '';
      const newInfoText =
        (this.params.new_info_text || '').trim() ||
        (await readTextMaybeJson(this.params.new_info_file_path)) ||
        '';
      if (!prevText) {
        throw new Error(
          'Missing previous report. Provide `previous_report_text` or `previous_report_file_path`.',
        );
      }
      if (!newInfoText) {
        throw new Error(
          'Missing new information. Provide `new_info_text` or `new_info_file_path`.',
        );
      }
      const grounding = await readTextMaybeJson(
        this.params.grounding_file_path,
      );

      const prompt = this.buildPrompt(prevText, newInfoText, grounding);
      const gemini = this.config.getGeminiClient();
      const abort = signal ?? new AbortController().signal;
      const response = await gemini.generateContent(
        [{ role: 'user', parts: [{ text: prompt }] }],
        {},
        abort,
      );
      const raw = (getResponseText(response) || '').trim();
      // Try to extract JSON object
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) {
        throw new Error('Failed to parse JSON from model output.');
      }
      let updated_report = '';
      let explanation = '';
      try {
        const obj = JSON.parse(match[0]);
        updated_report = (obj.updated_report || '').toString();
        explanation = (obj.explanation || '').toString();
      } catch (e) {
        throw new Error('JSON parse error for model output.');
      }

      // Determine output paths
      const baseDir = this.params.previous_report_file_path
        ? path.parse(this.params.previous_report_file_path).dir
        : process.cwd();
      const name = extractPatientNameFromFilename(
        this.params.previous_report_file_path,
      );
      const ts = timestamp();
      const reportPath =
        this.params.output_report_path ||
        path.join(baseDir, `${name}_${ts}_report_updated.txt`);
      const explPath =
        this.params.output_explanation_path ||
        path.join(baseDir, `${name}_${ts}_report_explanation.txt`);

      // Save files
      await fs.writeFile(reportPath, updated_report, 'utf-8');
      await fs.writeFile(explPath, explanation, 'utf-8');

      const md = `# Updated Medical Report (7-section)\n\n${updated_report}\n\n---\n\n# Explanation of Changes\n\n${explanation}\n\n_Saved report: ${reportPath}_\n\n_Saved explanation: ${explPath}_`;

      return {
        llmContent: JSON.stringify({
          success: true,
          updated_report_path: reportPath,
          explanation_path: explPath,
          previous_report_file_path: this.params.previous_report_file_path,
          new_info_file_path: this.params.new_info_file_path,
        }),
        returnDisplay: md,
        updated_report_path: reportPath,
        explanation_path: explPath,
        previous_report_file_path: this.params.previous_report_file_path,
        new_info_file_path: this.params.new_info_file_path,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: `Error updating medical report: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalReportEditorTool extends BaseDeclarativeTool<
  MedicalReportEditorParams,
  MedicalReportEditorResult
> {
  static readonly Name: string = 'medical_report_editor';

  constructor(private readonly config: Config) {
    super(
      MedicalReportEditorTool.Name,
      'MedicalReportEditor',
      'Edits an existing medical report with newly available information (e.g., physical exam findings or test results) and optional grounding context. Produces an updated 7-section report and a clear explanation of changes. Both are displayed and saved.\n\nWhen to use:\n- After new clinical information becomes available (e.g., physical examination findings, lab/imaging results).\n- When the user requests an updated medical report that integrates new data.\n- Provide prior report as file/text and the new info as file/text.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          previous_report_file_path: {
            type: 'string',
            description:
              'Path to previous medical report file (optional if `previous_report_text` provided).',
          },
          previous_report_text: {
            type: 'string',
            description: 'Raw text of previous medical report (optional if file is provided).',
          },
          new_info_file_path: {
            type: 'string',
            description: 'Path to new information (e.g., exam notes, test results). Optional if `new_info_text` provided.',
          },
          new_info_text: {
            type: 'string',
            description: 'Raw new information text (optional if file is provided).',
          },
          grounding_file_path: {
            type: 'string',
            description: 'Optional grounding/reference file for supporting context.',
          },
          output_report_path: {
            type: 'string',
            description:
              'Optional explicit output path for the updated report (defaults to <patient>_<timestamp>_report_updated.txt).',
          },
          output_explanation_path: {
            type: 'string',
            description:
              'Optional explicit output path for the explanation (defaults to <patient>_<timestamp>_report_explanation.txt).',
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
    params: MedicalReportEditorParams,
  ): string | null {
    const hasPrev = !!(
      (params.previous_report_file_path &&
        params.previous_report_file_path.trim() !== '') ||
      (params.previous_report_text && params.previous_report_text.trim() !== '')
    );
    const hasNew = !!(
      (params.new_info_file_path && params.new_info_file_path.trim() !== '') ||
      (params.new_info_text && params.new_info_text.trim() !== '')
    );
    if (!hasPrev) {
      return 'Provide previous report via `previous_report_text` or `previous_report_file_path`.';
    }
    if (!hasNew) {
      return 'Provide new information via `new_info_text` or `new_info_file_path`.';
    }
    return null;
  }

  protected createInvocation(
    params: MedicalReportEditorParams,
  ): ToolInvocation<MedicalReportEditorParams, MedicalReportEditorResult> {
    return new MedicalReportEditorInvocation(this.config, params);
  }
}

