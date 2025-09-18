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

export interface MedicalReferralParams {
  conversation_file_path?: string; // optional source report file
  text?: string; // optional source report raw text
  previous_specialty?: string; // aka current_specialty
  new_specialty?: string; // aka referral_specialty
  output_file_path?: string; // optional; default JSON in same dir or CWD
}

interface MedicalReferralResult extends ToolResult {
  report_json?: string;
  report_path?: string;
  conversation_file_path?: string;
}

async function readInput(conversationFilePath?: string, text?: string) {
  const t = (text || '').trim();
  if (t) return t;
  if (conversationFilePath && conversationFilePath.trim()) {
    const content = await fs.readFile(conversationFilePath, 'utf-8');
    return content.trim();
  }
  throw new Error('Provide either `text` or `conversation_file_path`.');
}

function defaultOutputPath(conversationFilePath?: string): string {
  const baseDir = conversationFilePath
    ? path.parse(conversationFilePath).dir
    : process.cwd();
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(
    d.getDate(),
  )}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return path.join(baseDir, `referral_report_${stamp}.json`);
}

class MedicalReferralInvocation extends BaseToolInvocation<
  MedicalReferralParams,
  MedicalReferralResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalReferralParams,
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
    return 'Generate a concise referral report (reason, attention points, brief patient info) for changing specialty; display and save as JSON.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false;
  }

  private async genSection(
    system: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const gemini = this.config.getGeminiClient();
    const abort = signal ?? new AbortController().signal;
    const response = await gemini.generateContent(
      [{ role: 'user', parts: [{ text: `${system}\n\n${userPrompt}` }] }],
      {},
      abort,
    );
    return (getResponseText(response) || '').trim();
  }

  async execute(signal?: AbortSignal): Promise<MedicalReferralResult> {
    try {
      const inputText = await readInput(
        this.params.conversation_file_path,
        this.params.text,
      );
      const curr = (this.params.previous_specialty || 'General Practice').trim();
      const ref = (this.params.new_specialty || 'Appropriate Specialty').trim();

      const reasonSystem =
        'You are a medical professional. Provide concise, clinical explanations in max 2 sentences.';
      const reasonUser = `Based on this medical report, provide a concise reason why this patient should be referred from ${curr} to ${ref}.\n\nMedical Report:\n${inputText}\n\nProvide ONLY the reason for referral in maximum 2 sentences. Be specific and clinical.`;
      const reason_for_referral = await this.genSection(
        reasonSystem,
        reasonUser,
        signal,
      );

      const attnSystem =
        'You are a medical professional. Provide concise, clinical attention points in max 2 sentences.';
      const attnUser = `Based on this medical report, what should the ${ref} specialist pay special attention to? Be specific and clinical.\n\nMedical Report:\n${inputText}\n\nProvide ONLY the key attention points in maximum 2 sentences.`;
      const pay_attention_to = await this.genSection(
        attnSystem,
        attnUser,
        signal,
      );

      const briefSystem =
        'You are a medical professional. Provide concise patient summaries in max 2 sentences.';
      const briefUser = `Based on this medical report, provide a brief patient summary for quick reference.\n\nMedical Report:\n${inputText}\n\nProvide ONLY a brief patient summary in maximum 2 sentences (age/gender, main complaint, key conditions).`;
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
        this.params.output_file_path ||
        defaultOutputPath(this.params.conversation_file_path);
      await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf-8');

      const md = `# Medical Referral Report\n\n- Date: ${report.date_generated}\n- From: ${curr}\n- To: ${ref}\n\n## Reason for Referral\n${reason_for_referral}\n\n## Pay Attention To\n${pay_attention_to}\n\n## Brief Patient Info\n${brief_patient_info}\n\n_Saved to: ${outPath}_`;

      return {
        llmContent: JSON.stringify({
          success: true,
          report_json: JSON.stringify(report),
          report_path: outPath,
          conversation_file_path: this.params.conversation_file_path,
        }),
        returnDisplay: md,
        report_json: JSON.stringify(report),
        report_path: outPath,
        conversation_file_path: this.params.conversation_file_path,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: JSON.stringify({ success: false, error: message }),
        returnDisplay: `Error generating medical referral: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalReferralTool extends BaseDeclarativeTool<
  MedicalReferralParams,
  MedicalReferralResult
> {
  static readonly Name: string = 'medical_referral';

  constructor(private readonly config: Config) {
    super(
      MedicalReferralTool.Name,
      'MedicalReferral',
      'Generates a concise referral report (reason, attention points, brief patient info) when changing specialties. Accepts either raw text or a current report file, displays the result, and saves it as JSON.\n\nWhen to use:\n- When the user’s detected specialty changes after specialty classification.\n- When a referral is requested from one specialty to another based on new information.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Path to current medical report file. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description:
              'Raw medical report text. Optional if `conversation_file_path` is provided.',
          },
          previous_specialty: {
            type: 'string',
            description: 'Current/previous specialty (default: General Practice).',
          },
          new_specialty: {
            type: 'string',
            description: 'New/referral specialty (default: Appropriate Specialty).',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit JSON output path. Defaults next to input (or CWD) as referral_report_<timestamp>.json.',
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
    params: MedicalReferralParams,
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
    params: MedicalReferralParams,
  ): ToolInvocation<MedicalReferralParams, MedicalReferralResult> {
    return new MedicalReferralInvocation(this.config, params);
  }
}

