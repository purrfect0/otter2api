import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { GatewayError } from './contract.mjs';

export const runtime = new URL('../.runtime/', import.meta.url);
export const settingsFile = new URL('settings.json', runtime);
export const settingsSchema = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  apiToken: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  workerToken: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  extensionKey: z.string().regex(/^[a-zA-Z0-9+/]+=*$/).max(1000),
  workerOrigin: z.string().regex(/^chrome-extension:\/[\/][a-p]{32}$/),
});

export async function loadSettings() {
  let data;
  try {
    data = JSON.parse(await readFile(settingsFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Run Install.cmd on Windows or npm run setup from the Otter2API project first.');
    throw new Error(`Cannot read local settings at ${fileURLToPath(settingsFile)}.`);
  }
  const settings = settingsSchema.safeParse(data);
  if (!settings.success) throw new Error('Otter2API settings are invalid.');
  return settings.data;
}

export async function apiRequest(path, body, clientSignal, query) {
  const { port, apiToken } = await loadSettings();
  const endpoint = new URL(`http://127.0.0.1:${port}`);
  endpoint.pathname = path;
  if (query) endpoint.search = new URLSearchParams(query).toString();
  const signal = AbortSignal.any([AbortSignal.timeout(115_000), ...(clientSignal ? [clientSignal] : [])]);
  let response;
  try {
    response = await fetch(endpoint, {
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (clientSignal?.aborted) throw error;
    if (signal.aborted) throw new Error('Local request expired. Check Otter history before retrying.');
    throw new Error(`Otter2API is unavailable at 127.0.0.1:${port}. Run Start.cmd, Start-Headless.cmd, or npm start.`);
  }
  const data = await response.json();
  if (!response.ok) throw new GatewayError(response.status, data.error?.code ?? 'gateway_error', data.error?.message ?? 'Otter2API request failed.');
  return data;
}
