import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addAntigravityServer } from '../scripts/connect-antigravity.mjs';

const server = {
  command: 'C:/Program Files/nodejs/node.exe',
  args: ['C:/Otter Tools/src/mcp.mjs'],
};

async function configFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'otter-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('creates a new Antigravity config and leaves it byte-identical on repeat', async t => {
  const path = join(await configFixture(t), 'config', 'mcp_config.json');
  await addAntigravityServer(path, server);
  const first = await readFile(path, 'utf8');
  assert.deepEqual(JSON.parse(first), { mcpServers: { otter2api: server } });
  assert.equal(await addAntigravityServer(path, server), null);
  assert.equal(await readFile(path, 'utf8'), first);
});

test('merges with a UTF-16 Antigravity config and saves its exact original bytes', async t => {
  const path = join(await configFixture(t), 'mcp_config.json');
  const original = { mcpServers: { example: { command: 'example', args: [] } }, otherSetting: 'Łódź' };
  const bytes = Buffer.from(`\uFEFF${JSON.stringify(original)}`, 'utf16le');
  await writeFile(path, bytes);
  const { backup } = await addAntigravityServer(path, server);
  assert.deepEqual(await readFile(backup), bytes);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    ...original,
    mcpServers: { ...original.mcpServers, otter2api: server },
  });
});

test('preserves both invalid Antigravity config and existing custom Otter2API entries', async t => {
  const path = join(await configFixture(t), 'mcp_config.json');
  const invalid = '{"mcpServers":';
  await writeFile(path, invalid);
  await assert.rejects(addAntigravityServer(path, server), /valid JSON/i);
  assert.equal(await readFile(path, 'utf8'), invalid);

  const custom = JSON.stringify({ mcpServers: { otter2api: { command: 'custom-node.exe' } } });
  await writeFile(path, custom);
  await assert.rejects(addAntigravityServer(path, server), /already exists/i);
  assert.equal(await readFile(path, 'utf8'), custom);
});
