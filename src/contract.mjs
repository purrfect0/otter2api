import { z } from 'zod';
import { JOB_PHASES, MAX_UPLOAD_FILES } from '../extension/chat-contract.js';

export { MAX_UPLOAD_FILES, threadUrl, validUuid } from '../extension/chat-contract.js';

export const MAX_PROMPT = 18_000;
const OTTER_MESSAGE_LIMIT = 10_000;
export const MAX_ANSWER = 200_000;
export const MODEL = 'otter';
export const VERSION = '0.7.3';
export const MAX_STATUS_WAIT_MS = 25_000;

export class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const localFiles = z.array(z.string().trim().min(1).max(1000)).min(1).max(MAX_UPLOAD_FILES).optional();
const text = z.string().max(MAX_PROMPT);
const nonemptyText = text.trim().min(1);

export const taskSchema = z.strictObject({
  prompt: nonemptyText.describe('The question or task to send to Otter AI Chat. The complete text message (prompt plus context) must fit within 10000 UTF-16 code units; attach larger code, diffs, logs, screenshots, or documents via files.'),
  files: localFiles.describe('Optional absolute local file paths (up to 10 files, max 25 MiB each / 100 MiB total): PNG, JPG, JPEG, WEBP, PDF, DOCX, PPTX, XLSX, CSV, TXT, MD'),
  context: nonemptyText.optional().describe('Optional text context, including results from tools called by the agent'),
});

const requestId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
export const conversationKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}:[a-z0-9][a-z0-9_.-]{0,63}$/);
export const submitSchema = taskSchema.extend({
  request_id: requestId.optional().describe('Optional stable key to return the same job on retry with the same input'),
  conversation_key: conversationKeySchema.optional().describe('Stable agent:project key, for example codex:ssj-camera. Reuse it for follow-ups in the same Otter chat. Omit it for a separate one-off chat.'),
});
export const jobIdSchema = z.uuidv4();
export const jobPhaseSchema = z.enum(JOB_PHASES);
export const fetchThreadSchema = z.strictObject({
  thread_uuid: z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i).optional().describe('threadUUID from an Otter chat link'),
  job_id: jobIdSchema.optional().describe('An Otter2API job with a saved chat link'),
}).refine(input => Boolean(input.thread_uuid) !== Boolean(input.job_id), 'Provide one of thread_uuid or job_id');
export const statusInputSchema = z.strictObject({
  job_id: jobIdSchema.describe('Job ID returned by otter_submit'),
  wait_ms: z.number().int().min(0).max(MAX_STATUS_WAIT_MS).optional().describe('Wait this many milliseconds for a final result before returning the current state'),
});

const completionSchema = z.strictObject({
  model: z.literal(MODEL).default(MODEL),
  messages: z.array(z.strictObject({
    role: z.enum(['system', 'developer', 'user', 'assistant']),
    content: z.union([text, z.array(z.strictObject({ type: z.literal('text'), text })).min(1).max(16)]),
  })).min(1).max(20),
  stream: z.literal(false).optional(),
  files: localFiles,
  context: nonemptyText.optional(),
});

function rejectLegacySourceParams(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const hasEffort = (Object.hasOwn(body, 'effort') && body.effort !== undefined) ||
    (Object.hasOwn(body, 'reasoning_effort') && body.reasoning_effort !== undefined);
  if (hasEffort) {
    throw new GatewayError(400, 'invalid_request', 'Do not pass effort or reasoning_effort. Otter2API automatically enforces max reasoning effort in the browser extension.');
  }
  const hasDocs = Object.hasOwn(body, 'google_docs') && body.google_docs !== undefined;
  const hasDrive = Object.hasOwn(body, 'drive_files') && body.drive_files !== undefined;
  if (hasDocs || hasDrive) {
    throw new GatewayError(400, 'invalid_request', 'google_docs and drive_files were removed in 0.7.0. Save materials locally and pass absolute paths via files.');
  }
}

export function prepareSubmission(body) {
  rejectLegacySourceParams(body);
  const { data } = submitSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Provide a non-empty prompt, up to 10 local file paths, and an optional lowercase agent:project conversation_key.');
  const { request_id, conversation_key, prompt, files, ...context } = data;
  return {
    request_id,
    conversation_key,
    source_urls: [],
    files: files ?? [],
    prompt: buildPrompt({ messages: [{ role: 'user', content: prompt }], ...context }),
  };
}

export function prepareCompletion(body) {
  rejectLegacySourceParams(body);
  const { data } = completionSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Use model otter, text messages, stream false, and optional local file paths in files.');
  return {
    prompt: buildPrompt(data),
    files: data.files ?? [],
  };
}

export function buildPrompt(body) {
  rejectLegacySourceParams(body);
  const { data } = completionSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Use model otter, text messages, stream false, and optional local file paths in files.');

  const messages = data.messages.map(({ role, content }) => ({
    role,
    text: (typeof content === 'string' ? content : content.map(part => part.text).join('\n')).trim(),
  }));
  if (!messages.some(message => message.role === 'user' && message.text)) {
    throw new GatewayError(400, 'invalid_request', 'Provide a non-empty user message.');
  }

  const sections = [messages.length === 1 ? messages[0].text : messages.map(message => `${message.role}:\n${message.text}`).join('\n\n')];
  if (data.context) sections.push(`Reference data for this task:\n${data.context}`);
  const prompt = sections.join('\n\n');
  assertOtterPromptLength(prompt);
  return prompt;
}

export function assertOtterPromptLength(prompt) {
  if (prompt.length > OTTER_MESSAGE_LIMIT) {
    throw new GatewayError(400, 'otter_prompt_too_long',
      `Otter AI Chat accepts up to ${OTTER_MESSAGE_LIMIT} UTF-16 code units. The complete message has ${prompt.length}. Shorten the prompt or save large text/diffs/logs to a local .md/.txt file and attach it via files.`);
  }
}
