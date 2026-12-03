import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadSettings, runtime, settingsFile, settingsSchema } from './local.mjs';

const buildDirectory = new URL('extension/', runtime);
const sourceDirectory = new URL('../extension/', import.meta.url);
const scripts = ['worker.js', 'otter.js', 'chat-contract.js', 'browser-run.js'];
await mkdir(buildDirectory, { recursive: true, mode: 0o700 });

async function makeSettings() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const browserId = createHash('sha256').update(der).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, letter => 'abcdefghijklmnop'[Number.parseInt(letter, 16)]);
  const settings = settingsSchema.parse({
    port: 17865,
    apiToken: randomBytes(32).toString('base64url'),
    workerToken: randomBytes(32).toString('base64url'),
    extensionKey: der.toString('base64'),
    workerOrigin: `chrome-extension://${browserId}`,
  });
  try {
    await writeFile(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return loadSettings();
}

const settings = await readFile(settingsFile).then(loadSettings, error => {
  if (error.code === 'ENOENT') return makeSettings();
  throw error;
});
const manifest = JSON.parse(await readFile(new URL('manifest.json', sourceDirectory), 'utf8'));
manifest.key = settings.extensionKey;
const workerEndpoint = `ws://127.0.0.1:${settings.port}/worker`;
const pairingModule = [
  `export const endpoint = ${JSON.stringify(workerEndpoint)};`,
  `export const token = ${JSON.stringify(settings.workerToken)};`,
  '',
].join('\n');

await Promise.all([
  writeFile(new URL('manifest.json', buildDirectory), `${JSON.stringify(manifest, null, 2)}\n`),
  writeFile(new URL('pairing.js', buildDirectory), pairingModule, { mode: 0o600 }),
  ...scripts.map(file => copyFile(new URL(file, sourceDirectory), new URL(file, buildDirectory))),
]);

console.log(`Load the unpacked extension from ${fileURLToPath(buildDirectory)}`);
