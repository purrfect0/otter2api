export const LEGACY_JOB_TIMEOUT_MS = 285_000;
export const JOB_TIMEOUT_MS = 900_000;
export const THREAD_READ_TIMEOUT_MS = 45_000;
export const MAX_CONCURRENT_JOBS = 4;
export const JOB_PHASES = [
  'opening_chat', 'preparing_message', 'waiting_for_response', 'generating', 'reading_response', 'final_check',
];

const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function validUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function threadUrl(value) {
  if (typeof value !== 'string' || value.length >= 500) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const id = url.searchParams.get('threadUUID');
  if (url.origin !== 'https://otter.ai' || url.username || url.password || url.pathname !== '/otter-chat' ||
      !validUuid(id)) return null;
  return `https://otter.ai/otter-chat?threadUUID=${id}`;
}
