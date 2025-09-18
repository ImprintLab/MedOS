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

export interface MedicalTestSuggesterParams {
  conversation_file_path?: string; // optional: read patient/report data from file
  text?: string; // optional: raw input text
  current_diagnosis?: string; // optional: suspected/current diagnosis to tailor tests
  request_tests?: string | string[]; // optional: requested tests to evaluate
  output_file_path?: string; // optional: default derives from input
}

interface MedicalTestSuggesterResult extends ToolResult {
  suggestions_path?: string;
  conversation_file_path?: string;
}

async function readInputText(filePath?: string, text?: string): Promise<string> {
  const t = (text || '').trim();
  if (t) return t;
  if (filePath && filePath.trim()) {
    const content = await fs.readFile(filePath, 'utf-8');
    const trimmed = content.trim();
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
  return path.join(dir, `${name}_suggested_tests.txt`);
}

class MedicalTestSuggesterInvocation extends BaseToolInvocation<
  MedicalTestSuggesterParams,
  MedicalTestSuggesterResult
> {
  constructor(
    private readonly config: Config,
    params: MedicalTestSuggesterParams,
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
    return 'Suggests appropriate medical tests (with brief rationale), displays them, and saves to a sidecar file.';
  }

  override async shouldConfirmExecute(): Promise<false> {
    return false;
  }

  async execute(signal?: AbortSignal): Promise<MedicalTestSuggesterResult> {
    try {
      const inputFile = this.params.conversation_file_path;
      const content = await readInputText(inputFile, this.params.text);

      const reqTests = Array.isArray(this.params.request_tests)
        ? this.params.request_tests.join(', ')
        : (this.params.request_tests || '').toString();

      const contextLines: string[] = [];
      if (this.params.current_diagnosis && this.params.current_diagnosis.trim()) {
        contextLines.push(`Current (suspected) diagnosis: ${this.params.current_diagnosis}`);
      }
      if (reqTests.trim()) {
        contextLines.push(`User requested tests to consider: ${reqTests}`);
      }

      const context = contextLines.length ? contextLines.join('\n') + '\n\n' : '';

      const prompt = `${context}Patient data/report:\n${content}\n\nTask: Suggest the most appropriate diagnostic tests to assist diagnosis or management now. For each test, include a 1-line clinical rationale and note any high-yield timing/preparation if relevant. If tests are already done, suggest confirmatory or next-step tests only if warranted.\n\nOutput format:\n- Test Name — Rationale\n- Test Name — Rationale\n(3–8 bullet points total, prioritize highest yield first)`;

      const gemini = this.config.getGeminiClient();
      const abort = signal ?? new AbortController().signal;
      const response = await gemini.generateContent(
        [{ role: 'user', parts: [{ text: prompt }] }],
        {},
        abort,
      );
      const suggestions = (getResponseText(response) || '').trim();

      const outPath = this.params.output_file_path || defaultOutputPath(inputFile);
      // Append if exists, otherwise create
      try {
        let prefix = '';
        try {
          await fs.stat(outPath);
          prefix = '\n';
        } catch {}
        await fs.writeFile(outPath, prefix + suggestions, { encoding: 'utf-8', flag: 'a' });
      } catch {}

      const md = `# Suggested Medical Tests\n\n${suggestions}\n\n_Saved to: ${outPath}_`;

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
        returnDisplay: `Error suggesting tests: ${message}`,
        error: { message },
      };
    }
  }
}

export class MedicalTestSuggesterTool extends BaseDeclarativeTool<
  MedicalTestSuggesterParams,
  MedicalTestSuggesterResult
> {
  static readonly Name: string = 'medical_test_suggester';

  constructor(private readonly config: Config) {
    super(
      MedicalTestSuggesterTool.Name,
      'MedicalTestSuggester',
      'Suggests appropriate medical tests based on current patient data or report (file or raw text), displays the suggestions, and saves them to a file.\n\nWhen to use:\n- When additional information is needed to assist diagnosis (e.g., incomplete clinical picture).\n- When the user mentions or requests medical tests.\n- When planning next steps near the end of a session.\n\nInput can be either `text` or `conversation_file_path`. Optionally provide `current_diagnosis` and/or `request_tests` to tailor suggestions.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          conversation_file_path: {
            type: 'string',
            description:
              'Absolute path to the patient/report file. Optional if `text` is provided.',
          },
          text: {
            type: 'string',
            description: 'Raw text input to analyze. Optional if `conversation_file_path` is provided.',
          },
          current_diagnosis: {
            type: 'string',
            description:
              'Optional suspected/current diagnosis used to tailor suggested tests.',
          },
          request_tests: {
            anyOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description:
              'Optional specific tests mentioned by the user to consider or evaluate.',
          },
          output_file_path: {
            type: 'string',
            description:
              'Optional explicit output path for the suggested tests. Defaults to <patient_name>_suggested_tests.txt next to input (or in CWD).',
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
    params: MedicalTestSuggesterParams,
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
    params: MedicalTestSuggesterParams,
  ): ToolInvocation<MedicalTestSuggesterParams, MedicalTestSuggesterResult> {
    return new MedicalTestSuggesterInvocation(this.config, params);
  }
}

