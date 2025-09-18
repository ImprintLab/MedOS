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
  ToolResult,
} from './tools.js';

import { Config } from '../config/config.js';
import { getResponseText } from '../utils/generateContentResponseUtilities.js';
import * as fs from 'fs/promises';
import * as path from 'node:path';
import os from 'node:os';
import { QWEN_DIR } from '../utils/paths.js';

/**
 * Parameters for the PatientInquery tool
 */
export interface PatientInqueryParams {
  /**
   * The latest message from the patient (user input).
   */
  patient_input: string;

  /**
   * Optional path to an existing conversation file to continue.
   * If omitted, a new conversation will be created using the extracted patient name.
   */
  conversation_file_path?: string;
}

interface PatientInqueryResult extends ToolResult {
  conversation_file_path?: string;
  patient_name?: string;
}

const CONVERSATIONS_SUBDIR = 'conversations';

function nowDateStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear().toString() + pad(d.getMonth() + 1) + pad(d.getDate());
}

function timeOfDay(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function ensureDirExists(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

function sanitizeName(raw: string): string {
  // Preserve case; replace spaces and unsafe characters with underscores
  return raw
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_');
}

async function appendLine(filePath: string, speaker: 'Doctor' | 'Patient', text: string) {
  const line = `[${timeOfDay()}] ${speaker}: ${text}\n`;
  await fs.appendFile(filePath, line, 'utf-8');
}

async function readTail(filePath: string, maxBytes = 8000): Promise<string> {
  try {
    const stat = await fs.stat(filePath);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const handle = await fs.open(filePath, 'r');
    const { buffer } = await handle.read({
      buffer: Buffer.alloc(size - start),
      offset: 0,
      length: size - start,
      position: start,
    });
    await handle.close();
    return buffer.toString('utf-8');
  } catch {
    return '';
  }
}

class PatientInqueryInvocation extends BaseToolInvocation<
  PatientInqueryParams,
  PatientInqueryResult
> {
  constructor(
    private readonly config: Config,
    params: PatientInqueryParams,
  ) {
    super(params);
  }

  override getDescription(): string {
    return 'Record patient input, generate a compassionate single-question doctor reply, and update the conversation log.';
  }

  private getConversationsDir(): string {
    return path.join(os.homedir(), QWEN_DIR, CONVERSATIONS_SUBDIR);
  }

  private getDailyConversationPathForName(safeName: string): string {
    const dir = this.getConversationsDir();
    const dateOnly = nowDateStamp();
    const filename = `${safeName}_${dateOnly}_conversation.txt`;
    return path.join(dir, filename);
  }

  private async extractPatientName(signal: AbortSignal, text: string): Promise<string> {
    const gemini = this.config.getGeminiClient();
    const response = await gemini.generateContent(
      [
        {
          role: 'user',
          parts: [
            {
              text: `Extract the person's name from the following text.\n\nStrict rules:\n- Return ONLY the name, preserving original capitalization\n- Do NOT add any extra words, punctuation, or quotes\n- If NO name is present, return EXACTLY: Patient\n\n<text>\n${text}\n</text>`,
            },
          ],
        },
      ],
      {},
      signal,
    );
    const name = (getResponseText(response) || 'Patient').trim();
    return name;
  }

  private async generateDoctorGreeting(signal: AbortSignal, patientInput: string): Promise<string> {
    const gemini = this.config.getGeminiClient();
    const response = await gemini.generateContent(
      [
        {
          role: 'user',
          parts: [
            {
              text: `You are a medical assistant. The patient has just told you their name or greeted you. Acknowledge their name and ask how you can help them today in a warm, concise way.\n\nPatient said: "${patientInput}"`,
            },
          ],
        },
      ],
      {},
      signal,
    );
    return (getResponseText(response) || '').trim();
  }

  private async generateDoctorFollowup(
    signal: AbortSignal,
    conversationTail: string,
    patientInput: string,
  ): Promise<string> {
    const system = `You are a compassionate medical assistant to understand and record patient information.\n- Ask at most ONE question per response\n- Do NOT provide a diagnosis\n- Be empathetic and concise`;

    const prompt = `${system}\n\nConversation so far (most recent last):\n-----\n${conversationTail}\n-----\n\nThe patient just said: "${patientInput}"\n\nRespond as the Doctor with a single, empathetic question.`;

    const gemini = this.config.getGeminiClient();
    const response = await gemini.generateContent(
      [
        { role: 'user', parts: [{ text: prompt }] },
      ],
      {},
      signal,
    );
    return (getResponseText(response) || '').trim();
  }

  async execute(signal: AbortSignal): Promise<PatientInqueryResult> {
    const input = (this.params.patient_input || '').trim();
    if (!input) {
      return {
        llmContent: 'Error: patient_input cannot be empty.',
        returnDisplay: 'patient_input cannot be empty.',
      };
    }

    try {
      let conversationPath = this.params.conversation_file_path?.trim();
      let createdNew = false;
      let patientName: string | undefined = undefined;

      if (!conversationPath) {
        // Start or continue today's conversation by patient name
        patientName = await this.extractPatientName(signal, input);
        const safeName = sanitizeName(patientName);
        const dir = this.getConversationsDir();
        await ensureDirExists(dir);
        const dailyPath = this.getDailyConversationPathForName(safeName);

        try {
          // If the file exists for today, continue it; otherwise, create it
          await fs.stat(dailyPath);
          conversationPath = dailyPath; // continue existing
        } catch {
          // Create new file for today
          await fs.writeFile(
            dailyPath,
            `Conversation started at ${new Date().toISOString()}\n${'='.repeat(50)}\n`,
            'utf-8',
          );
          createdNew = true;
          conversationPath = dailyPath;
        }

        // Conversation should start with the patient's message
        await appendLine(conversationPath, 'Patient', input);

        // Doctor follows with a greeting for first message of the day; otherwise a follow-up
        let doctor: string;
        if (createdNew) {
          doctor = await this.generateDoctorGreeting(signal, input);
        } else {
          const tail = await readTail(conversationPath);
          doctor = await this.generateDoctorFollowup(signal, tail, input);
        }
        await appendLine(conversationPath, 'Doctor', doctor);

        return {
          llmContent: doctor,
          returnDisplay: createdNew
            ? `Started new conversation for ${patientName}.`
            : 'Updated conversation.',
          conversation_file_path: conversationPath,
          patient_name: patientName,
        };
      }

      // Continuing an existing conversation (explicit path provided)
      // First, append patient's latest message
      await appendLine(conversationPath, 'Patient', input);

      // Read recent history and generate next Doctor response
      const tail = await readTail(conversationPath);
      const doctor = await this.generateDoctorFollowup(signal, tail, input);
      await appendLine(conversationPath, 'Doctor', doctor);

      return {
        llmContent: doctor,
        returnDisplay: `${createdNew ? 'Started' : 'Updated'} conversation.`,
        conversation_file_path: conversationPath,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: `Error: ${message}`,
      };
    }
  }
}

/**
 * Tool: PatientInquery
 *
 * Simulates a doctor-patient conversation turn by turn:
 * - If no conversation_file_path is provided, extracts the patient's name from patient_input,
 *   starts a new conversation log, and returns a greeting that acknowledges the name and asks how to help.
 * - If conversation_file_path is provided, appends the patient's input, generates a compassionate single-question
 *   doctor reply based on recent history, appends it, and returns the reply.
 *
 * Conversation logs are stored under ~/.medos/conversations.
 */
export class PatientInqueryTool extends BaseDeclarativeTool<
  PatientInqueryParams,
  PatientInqueryResult
> {
  static readonly Name: string = 'patient_inquery';

  constructor(private readonly config: Config) {
    super(
      PatientInqueryTool.Name,
      'PatientInquery',
      'Records a patient inquiry and generates a compassionate, single-question doctor reply. If no conversation exists, it extracts the patient name from input, starts or resumes today\'s log, and replies. Otherwise, it appends both sides to the existing log.\n\nWhen to use:\n- ALWAYS call this tool for each user message during a medical inquiry (symptoms, feeling unwell, health questions), instead of replying directly.\n- Continue calling it on every subsequent patient turn until the inquiry concludes.\n- The tool automatically manages the conversation log under ~/.medos/conversations (paths are not shown to the user).',
      Kind.Other,
      {
        type: 'object',
        properties: {
          patient_input: {
            type: 'string',
            description: "The patient's latest message.",
          },
          conversation_file_path: {
            type: 'string',
            description:
              'Path to an existing conversation file to continue. If omitted, a new conversation is created.',
          },
        },
        required: ['patient_input'],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      true, // isOutputMarkdown
      false, // canUpdateOutput
    );
  }

  protected override validateToolParamValues(
    params: PatientInqueryParams,
  ): string | null {
    if (!params.patient_input || params.patient_input.trim() === '') {
      return "The 'patient_input' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: PatientInqueryParams,
  ): ToolInvocation<PatientInqueryParams, PatientInqueryResult> {
    return new PatientInqueryInvocation(this.config, params);
  }
}
