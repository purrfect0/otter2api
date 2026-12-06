import { z } from 'zod';
import { JOB_PHASES, MAX_UPLOAD_FILES } from '../extension/chat-contract.js';

export { MAX_UPLOAD_FILES, threadUrl, validUuid } from '../extension/chat-contract.js';

export const MAX_PROMPT = 18_000;
const OTTER_MESSAGE_LIMIT = 10_000;
export const MAX_ANSWER = 200_000;
export const MODEL = 'otter';
export const VERSION = '0.6.0';
export const MAX_STATUS_WAIT_MS = 25_000;

export class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizeDoc(raw) {
  const url = URL.parse(raw);
  if (!url || url.origin !== 'https://docs.google.com' || url.username || url.password) return null;
  const path = /^\/document\/(?:u\/\d+\/)?d\/([\w-]{5,160})(?:\/(?:edit|view|mobilebasic))?\/?$/.exec(url.pathname);
  if (!path) return null;
  const result = new URL(`https://docs.google.com/document/d/${path[1]}/edit`);
  for (const field of ['tab', 'resourcekey']) {
    const value = url.searchParams.get(field);
    if (value && /^[\w.-]{1,160}$/.test(value)) result.searchParams.set(field, value);
  }
  return result.href;
}

function normalizeDriveFile(raw) {
  const url = URL.parse(raw);
  if (!url || url.origin !== 'https://drive.google.com' || url.username || url.password) return null;
  const path = /^\/file\/(?:u\/\d+\/)?d\/([\w-]{5,160})(?:\/(?:view|edit|preview))?\/?$/.exec(url.pathname);
  if (!path) return null;
  const result = new URL(`https://drive.google.com/file/d/${path[1]}/view`);
  const resourceKey = url.searchParams.get('resourcekey');
  if (resourceKey && /^[\w.-]{1,160}$/.test(resourceKey)) result.searchParams.set('resourcekey', resourceKey);
  return result.href;
}

const docLink = z.string().max(800).refine(value => Boolean(normalizeDoc(value)), 'Expected a Google Docs URL');
const googleDocs = z.array(docLink).max(8).optional();
const driveLink = z.string().max(800).refine(value => Boolean(normalizeDriveFile(value)), 'Expected a Google Drive file URL');
const driveFiles = z.array(driveLink).max(8).optional();
const localFiles = z.array(z.string().trim().min(1).max(1000)).min(1).max(MAX_UPLOAD_FILES).optional();
const text = z.string().max(MAX_PROMPT);
const nonemptyText = text.trim().min(1);

export const taskSchema = z.strictObject({
  prompt: nonemptyText.describe('The question or task to send to Otter AI Chat. The complete message, including context and source links, must fit within 10000 UTF-16 code units.'),
  google_docs: googleDocs.describe('Optional Google Docs URLs accessible to Otter’s linked account'),
  drive_files: driveFiles.describe('Optional Google Drive file links for text formats such as TXT, Markdown, or CSV'),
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
  google_docs: googleDocs,
  drive_files: driveFiles,
  files: localFiles,
  context: nonemptyText.optional(),
});

function sourceUrls(data) {
  return [...new Set([...(data.google_docs ?? []).map(normalizeDoc), ...(data.drive_files ?? []).map(normalizeDriveFile)])];
}

export function prepareSubmission(body) {
  const { data } = submitSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Provide a non-empty prompt, valid source links, up to 10 local file paths, and an optional lowercase agent:project conversation_key.');
  const { request_id, conversation_key, prompt, files, ...context } = data;
  return {
    request_id,
    conversation_key,
    source_urls: sourceUrls(context),
    files: files ?? [],
    prompt: buildPrompt({ messages: [{ role: 'user', content: prompt }], ...context }),
  };
}

export function prepareCompletion(body) {
  const { data } = completionSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Use model otter, text messages, and stream false. Use google_docs, drive_files, or files for sources.');
  return {
    prompt: buildPrompt(data),
    files: data.files ?? [],
  };
}

export function buildPrompt(body) {
  const { data } = completionSchema.safeParse(body);
  if (!data) throw new GatewayError(400, 'invalid_request', 'Use model otter, text messages, and stream false. Use google_docs or drive_files for sources.');

  const messages = data.messages.map(({ role, content }) => ({
    role,
    text: (typeof content === 'string' ? content : content.map(part => part.text).join('\n')).trim(),
  }));
  if (!messages.some(message => message.role === 'user' && message.text)) {
    throw new GatewayError(400, 'invalid_request', 'Provide a non-empty user message.');
  }

  const sections = [messages.length === 1 ? messages[0].text : messages.map(message => `${message.role}:\n${message.text}`).join('\n\n')];
  const sources = sourceUrls(data);
  if (sources.length > 8) throw new GatewayError(400, 'invalid_request', 'Use at most eight source URLs per task.');
  if (sources.length) sections.push(`Sources for this task. Read them via Google Drive:\n${sources.join('\n')}`);
  if (data.context) sections.push(`Reference data for this task:\n${data.context}`);
  const prompt = sections.join('\n\n');
  assertOtterPromptLength(prompt);
  return prompt;
}

export function assertOtterPromptLength(prompt) {
  if (prompt.length > OTTER_MESSAGE_LIMIT) {
    throw new GatewayError(400, 'otter_prompt_too_long',
      `Otter AI Chat accepts up to ${OTTER_MESSAGE_LIMIT} UTF-16 code units. The complete message has ${prompt.length}. Shorten the prompt or move context to a Drive document and pass its link.`);
  }
}
