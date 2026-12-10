import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { addAntigravityServer, installSkillFile } from '../scripts/connect-antigravity.mjs';

const execFileAsync = promisify(execFile);

const server = {
  command: 'C:/Program Files/nodejs/node.exe',
  args: ['C:/Otter Tools/src/mcp.mjs'],
};

const ALLOWED_FILES = new Set([
  '.agents/skills/otter2api/SKILL.md',
  '.gitattributes',
  '.gitignore',
  'Install.cmd',
  'README.md',
  'Start-Headless.cmd',
  'Start.cmd',
  'docs/AGENT-PROMPT.txt',
  'docs/OTTER-PERSONA.txt',
  'docs/bridge.svg',
  'extension/browser-run.js',
  'extension/chat-contract.js',
  'extension/main-effort.js',
  'extension/manifest.json',
  'extension/otter.js',
  'extension/worker.js',
  'package-lock.json',
  'package.json',
  'scripts/connect-antigravity.mjs',
  'scripts/install.ps1',
  'src/ask.mjs',
  'src/browser.mjs',
  'src/contract.mjs',
  'src/gateway.mjs',
  'src/jobs.mjs',
  'src/local.mjs',
  'src/mcp.mjs',
  'src/server.mjs',
  'src/setup.mjs',
  'src/uploads.mjs',
  'test/browser-run.test.mjs',
  'test/gateway.test.mjs',
  'test/headless-browser.test.mjs',
  'test/jobs.test.mjs',
  'test/mcp.test.mjs',
  'test/queue-recovery.test.mjs',
  'test/otter.test.mjs',
  'test/uploads.test.mjs',
  'test/windows-config.test.mjs',
  'test/worker.test.mjs',
]);

async function walkFiles(root, rel = '') {
  const out = [];
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    if (['.git', 'node_modules', '.runtime'].includes(entry.name)) continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await walkFiles(root, next));
    else out.push(next);
  }
  return out.sort();
}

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

test('installSkillFile installs skill atomically, skips byte-identical repeats, and backs up modified files', async t => {
  const dir = await configFixture(t);
  const src = join(dir, 'source-SKILL.md');
  const dest = join(dir, 'nested', 'skills', 'otter2api', 'SKILL.md');
  await writeFile(src, '# Skill v0.7.0\n', 'utf8');

  const first = await installSkillFile(src, dest);
  assert.deepEqual(first, {});
  assert.equal(await readFile(dest, 'utf8'), '# Skill v0.7.0\n');
  assert.equal(await installSkillFile(src, dest), null);

  await writeFile(src, '# Skill v0.7.1\n', 'utf8');
  const updated = await installSkillFile(src, dest);
  assert.ok(updated?.backup);
  assert.equal(await readFile(dest, 'utf8'), '# Skill v0.7.1\n');
  assert.equal(await readFile(updated.backup, 'utf8'), '# Skill v0.7.0\n');
});

test('public release allowlist excludes runtime secrets, personal links, and local experiments', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = await walkFiles(root);
  assert.deepEqual(files, [...ALLOWED_FILES].sort());

  if (existsSync(join(root, '.git'))) {
    const { stdout } = await execFileAsync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard']);
    const gitFiles = stdout.split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(gitFiles, [...ALLOWED_FILES].sort());
  }

  const manifest = JSON.parse(await readFile(join(root, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(Object.hasOwn(manifest, 'key'), false);
  assert.deepEqual(manifest.content_scripts?.[0]?.js, ['main-effort.js']);
  assert.equal(manifest.content_scripts?.[0]?.world, 'MAIN');

  const forbidden = [
    new RegExp('C:' + '[\\\\/]' + 'Users' + '[\\\\/]' + 'User', 'i'),
    new RegExp('DESKTOP' + '-', 'i'),
    new RegExp('H:' + '\\\\' + 'Мой диск', 'i'),
    new RegExp('1DudGelKKpi9VD_' + 'rlU9HEYao3iSShLl69'),
    new RegExp('1o_O7feVWUhBg9CiSfwIy64Di4QpSou3h-' + 'HHChPgNi1s'),
    new RegExp('13\\.' + '143\\.'),
    new RegExp('192\\.' + '168\\.'),
    new RegExp('194\\.' + '50\\.'),
  ];

  for (const rel of files) {
    const content = await readFile(join(root, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(content, pattern, `Forbidden pattern ${pattern} matched in ${rel}`);
    }
  }
});
