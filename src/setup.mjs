import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runtime, settingsSchema } from './local.mjs';

const sourceDirectory = new URL('../extension/', import.meta.url);
const scripts = ['worker.js', 'otter.js', 'main-effort.js', 'chat-contract.js', 'browser-run.js'];

function toDirUrl(dir) {
  if (dir instanceof URL) {
    return dir.href.endsWith('/') ? dir : new URL(`${dir.href}/`);
  }
  const href = pathToFileURL(resolve(dir)).href;
  return new URL(href.endsWith('/') ? href : `${href}/`);
}

function parseSettings(raw, targetFile) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Cannot read local settings at ${fileURLToPath(targetFile)}.`);
  }
  const parsed = settingsSchema.safeParse(data);
  if (!parsed.success) throw new Error('Otter2API settings are invalid.');
  return parsed.data;
}

async function readOrCreateSettings(baseRuntime) {
  const targetSettingsFile = new URL('settings.json', baseRuntime);
  try {
    return parseSettings(await readFile(targetSettingsFile, 'utf8'), targetSettingsFile);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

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
    await writeFile(targetSettingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return parseSettings(await readFile(targetSettingsFile, 'utf8'), targetSettingsFile);
}

export async function prepareExtension({ headless = false, runtimeDir = runtime } = {}) {
  const baseRuntime = toDirUrl(runtimeDir);
  await mkdir(baseRuntime, { recursive: true, mode: 0o700 });
  const buildDirectory = new URL(headless ? 'headless-extension/' : 'extension/', baseRuntime);
  await mkdir(buildDirectory, { recursive: true, mode: 0o700 });

  const settings = await readOrCreateSettings(baseRuntime);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', sourceDirectory), 'utf8'));
  const baseVersion = String(manifest.version);
  let nextBuild = 1;
  try {
    const existingManifest = JSON.parse(await readFile(new URL('manifest.json', buildDirectory), 'utf8'));
    const buildPattern = new RegExp(`^${baseVersion.replace(/\./g, '\\.')}\\.(\\d+)$`);
    const matched = buildPattern.exec(String(existingManifest?.version ?? ''));
    if (matched) nextBuild = Math.min(65_535, Number(matched[1]) + 1);
  } catch {
    // fresh install starts at .1
  }
  manifest.version_name = baseVersion;
  manifest.version = `${baseVersion}.${nextBuild}`;
  manifest.key = settings.extensionKey;
  const workerEndpoint = `ws://127.0.0.1:${settings.port}/worker`;
  const pairingModule = [
    `export const endpoint = ${JSON.stringify(workerEndpoint)};`,
    `export const token = ${JSON.stringify(settings.workerToken)};`,
    `export const activateTabs = ${Boolean(headless)};`,
    '',
  ].join('\n');

  await Promise.all([
    writeFile(new URL('manifest.json', buildDirectory), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(new URL('pairing.js', buildDirectory), pairingModule, { mode: 0o600 }),
    ...scripts.map(file => copyFile(new URL(file, sourceDirectory), new URL(file, buildDirectory))),
  ]);
  return fileURLToPath(buildDirectory);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes('--headless')) {
    console.log(`Prepared headless Chromium extension at ${await prepareExtension({ headless: true })}`);
  } else {
    const regular = await prepareExtension({ headless: false });
    const hasHeadless = await access(new URL('headless-extension/manifest.json', runtime)).then(() => true, () => false);
    if (hasHeadless) {
      await prepareExtension({ headless: true });
    }
    console.log(`Load the unpacked extension from ${regular}`);
  }
}
