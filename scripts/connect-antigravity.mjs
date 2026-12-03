import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readConfig(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function parseConfig(original) {
  if (!original) return {};
  const bom = original.subarray(0, 2).toString('hex');
  const encoding = { fffe: 'utf-16le', feff: 'utf-16be' }[bom] ?? 'utf-8';
  try {
    return JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(original));
  } catch {
    throw new Error('The existing Antigravity configuration is not valid JSON. Open View raw config to repair it.');
  }
}

export async function addAntigravityServer(path, server) {
  const original = await readConfig(path);
  const config = parseConfig(original);
  if (!isObject(config) || (Object.hasOwn(config, 'mcpServers') && !isObject(config.mcpServers))) {
    throw new Error('Invalid Antigravity configuration. Expected an mcpServers object.');
  }
  const servers = config.mcpServers ?? {};
  if (Object.hasOwn(servers, 'otter2api')) {
    const current = servers.otter2api;
    if (current?.command === server.command && Array.isArray(current.args)
      && current.args.length === 1 && current.args[0] === server.args[0]) return null;
    throw new Error('An otter2api entry already exists with different settings. Review it in View raw config.');
  }

  const content = JSON.stringify({ ...config, mcpServers: { ...servers, otter2api: server } }, null, 2) + '\n';
  const options = { flag: 'wx', mode: 0o600 };
  await mkdir(dirname(path), { recursive: true });
  if (!original) {
    await writeFile(path, content, options);
    return {};
  }

  const temporary = path + '.' + randomUUID() + '.tmp';
  const backup = path + '.otter2api-' + randomUUID() + '.bak';
  try {
    await writeFile(temporary, content, options);
    await writeFile(backup, original, options);
    if (!(await readConfig(path))?.equals(original)) {
      throw new Error('The Antigravity configuration changed during installation. Close its editor and retry.');
    }
    await rename(temporary, path);
    return { backup };
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const path = join(homedir(), '.gemini', 'config', 'mcp_config.json');
  const server = {
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.mjs', import.meta.url))],
  };
  try {
    const change = await addAntigravityServer(path, server);
    console.log(change === null ? 'Antigravity already configured.' : 'Antigravity configured. Refresh the MCP server list.');
    if (change?.backup) console.log('Backup: ' + change.backup);
  } catch (error) {
    console.error(error.message);
    console.error('Manual setup: add this entry inside the existing mcpServers object.');
    console.error(JSON.stringify({ otter2api: server }, null, 2));
    process.exitCode = 1;
  }
}
