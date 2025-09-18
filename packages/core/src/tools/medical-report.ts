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

export interface MedicalReportParams {
  conversation_file_path?: string;
  text?: string; // Raw medical text if no file is provided
  current_specialty?: string;
  referral_specialty?: string;
  output_file_path?: string; // Optional, default derives from input
}

interface MedicalReportResult extends ToolResult {
  report_json?: string; // JSON string of the structured report
  report_path?: string; // Where the JSON report was saved
  conversation_file_path?: string;
}

async function readInputText(
  filePath?: string,
  text?: string,
): Promise<{ content: string; fromFile: boolean }> {
  const t = (text || '').trim();
  if (t) return { content: t, fromFile: false };
  if (filePath && filePath.trim()) {
    const content = await fs.readFile(filePath, 'utf-8');
    return { content: content.trim(), fromFile: true };
  }
  throw new Error('Provide either `text` or `conversation_file_path`.');
}

function deriveDefaultOutputPath(
  conversationFilePath?: string,
): string {
  const baseDir = conversationFilePath
    ? path.parse(conversationFilePath).dir
    : process.cwd();
  const ts = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    ts.getFullYear().toString() +
    pad(ts.getMonth() + 1) +
    pad(ts.getDate()) +
    '_' +
    pad(ts.getHours()) +
    pad(ts.getMinutes()) +
    pad(ts.getSeconds());
  return path.join(baseDir, `referral_report_${stamp}.json`);
}

class MedicalReportInvocation extends BaseToolInvocation<
  MedicalReportParams,
  MedicalReportResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalReportParams,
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
    return 'Generate a concise medical referral report (reason for referral, attention points, brief patient info), show it to the user, and save it as JSON.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false; // Run silently without approval
  }

  private async genSection(
    system: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const gemini = this.config.getGeminiClient();
    const abort = signal ?? new AbortController().signal;
    const response = await gemini.generateContent(
      [
        { role: 'user', parts: [{ text: `${system}\n\n${userPrompt}` }] },
      ],
      {},
      abort,
    );
    return (getResponseText(response) || '').trim();
  }

  async execute(signal?: AbortSignal): Promise<MedicalReportResult> {
    const { conversation_file_path, text, current_specialty, referral_specialty } =
      this.params;

    try {
      const { content } = await readInputText(
        conversation_file_path,
        text,
      );

      const curr = (current_specialty || 'General Practice').trim();
      const ref = (referral_specialty || 'Appropriate Specialty').trim();

      const reasonSystem =
        'You are a medical professional. Provide concise, clinical explanations in maximum 2 sentences.';
      const reasonUser = `Based on this medical report, provide a concise reason why this patient should be referred from ${curr} to ${ref}.\n\nMedical Report:\n${content}\n\nProvide ONLY the reason for referral in maximum 2 sentences. Be specific and clinical.`;
      const reason_for_referral = await this.genSection(
        reasonSystem,
        reasonUser,
        signal,
      );

      const payAttnSystem =
        'You are a medical professional. Provide concise, clinical attention points in maximum 2 sentences.';
      const payAttnUser = `Based on this medical report, what should the ${ref} specialist pay special attention to? Be specific and clinical.\n\nMedical Report:\n${content}\n\nProvide ONLY the key attention points in maximum 2 sentences. Focus on the most critical clinical considerations for ${ref}.`;
      const pay_attention_to = await this.genSection(
        payAttnSystem,
        payAttnUser,
        signal,
      );

      const briefSystem =
        'You are a medical professional. Provide concise patient summaries in maximum 2 sentences.';
      const briefUser = `Based on this medical report, provide a brief patient summary for quick reference.\n\nMedical Report:\n${content}\n\nProvide ONLY a brief patient summary in maximum 2 sentences. Include age/gender, main complaint, and key medical conditions.`;
      const brief_patient_info = await this.genSection(
        briefSystem,
        briefUser,
        signal,
      );

      const report = {
        date_generated: new Date().toISOString().replace('T', ' ').slice(0, 19),
        current_specialty: curr,
        referral_specialty: ref,
        reason_for_referral,
        pay_attention_to,
        brief_patient_info,
      };

      const outPath =
        this.params.output_file_path || deriveDefaultOutputPath(conversation_file_path);
      await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf-8');

      // Prepare a user-visible markdown rendering
      const md = `# Medical Referral Report\n\n- Date: ${report.date_generated}\n- From: ${curr}\n- To: ${ref}\n\n## Reason for Referral\n${reason_for_referral}\n\n## Pay Attention To\n${pay_attention_to}\n\n## Brief Patient Info\n${brief_patient_info}\n\n_Saved to: ${outPath}_`;

      return {
        llmContent: JSON.stringify({
          success: true,
          report_json: JSON.stringify(report),
          report_path: outPath,
          conversation_file_path,
        }),
        returnDisplay: md, // Show to user
        report_json: JSON.stringify(report),
        report_path: outPath,
        conversation_file_path,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: `Error generating medical report: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalReportTool extends BaseDeclarativeTool<
  MedicalReportParams,
  MedicalReportResult
> {
  static readonly Name: string = 'medical_report';

  constructor(private readonly config: Config) {
    super(
      MedicalReportTool.Name,
      'MedicalReport',
      'Generates a concise medical referral report (reason for referral, attention points, brief patient info) from either raw text or a conversation file, shows it to the user, and saves it as JSON.\n\nWhen to use:\n- When the user requests a medical report/referral or to finish/close a medical session with a summary.\n- Use with either `text` or `conversation_file_path` as input.\n- The generated report is displayed and saved to a JSON file.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Absolute path to the conversation log file. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description:
              'Raw medical text for the report. Optional if `conversation_file_path` is provided.',
          },
          current_specialty: {
            type: 'string',
            description: 'Current specialty (default: General Practice).',
          },
          referral_specialty: {
            type: 'string',
            description: 'Referral specialty (default: Appropriate Specialty).',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit JSON output path. If omitted, saved next to input (or CWD) as referral_report_<timestamp>.json.',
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
    params: MedicalReportParams,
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
    params: MedicalReportParams,
  ): ToolInvocation<MedicalReportParams, MedicalReportResult> {
    return new MedicalReportInvocation(this.config, params);
  }
}
