import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the installed MCP launch command exposes otter_ask over stdio from a different working directory', { timeout: 5_000 }, async (t) => {
  const entry = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const output = lines[Symbol.asyncIterator]();

  async function request(message) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    if (message.id === undefined) return;
    while (true) {
      const { value, done } = await output.next();
      if (done) assert.fail('The stdio server did not send a response.');
      const response = JSON.parse(value);
      if (response.id === message.id) {
        assert.equal(response.error, undefined);
        return response.result;
      }
    }
  }

  const initialize = await request({ id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' },
  } });
  assert.equal(initialize.serverInfo.name, 'otter2api');
  await request({ method: 'notifications/initialized' });
  const { tools } = await request({ id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['otter_ask', 'otter_fetch_thread', 'otter_status', 'otter_submit']);
  const reader = tools.find(tool => tool.name === 'otter_fetch_thread');
  assert.equal(reader.annotations.readOnlyHint, true);
  assert.equal(reader.inputSchema.properties.job_id.type, 'string');
  assert.equal(reader.inputSchema.properties.thread_uuid.type, 'string');
  assert.deepEqual(tools[0].inputSchema.required, ['prompt']);
  assert.equal(tools.find(tool => tool.name === 'otter_ask').inputSchema.properties.google_docs, undefined);
  assert.equal(tools.find(tool => tool.name === 'otter_ask').inputSchema.properties.drive_files, undefined);
  assert.equal(tools.find(tool => tool.name === 'otter_ask').inputSchema.properties.context.type, 'string');
  assert.equal(tools.find(tool => tool.name === 'otter_ask').inputSchema.properties.files.type, 'array');
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.google_docs, undefined);
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.drive_files, undefined);
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.effort, undefined);
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.reasoning_effort, undefined);
  assert.match(tools.find(tool => tool.name === 'otter_submit').description, /do not pass effort/i);
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.files.type, 'array');
  assert.equal(tools.find(tool => tool.name === 'otter_submit').inputSchema.properties.conversation_key.type, 'string');
  assert.deepEqual(tools.find(tool => tool.name === 'otter_status').inputSchema.required, ['job_id']);

  const exited = once(child, 'exit');
  child.stdin.end();
  assert.equal((await exited)[0], 0);
});
