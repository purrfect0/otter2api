import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

for (const active of [false, true]) test(`the worker owns its chat and creates tabs with active=${active}`, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  const pairing = 'export const endpoint = "ws://local/worker", token = "test";';
  await writeFile(join(directory, 'pairing.js'), active ? `${pairing}\nexport const activateTabs = true;` : pairing);

  const outbound = [];
  const removed = [];
  const opened = [];
  const argumentsByRun = [];
  const injectionOptions = [];
  let updated;
  let socket;
  let nextTab = 0;
  let injections = 0;
  const ignored = { addListener() {} };
  t.mock.method(globalThis, 'setInterval', () => undefined);
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { outbound.push(JSON.parse(data)); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  const platform = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: { addListener(fn) { updated = fn; } },
      create: async ({ url, active }) => { opened.push({ url, active }); return { id: ++nextTab }; },
      get: async id => id === 5
        ? { id, status: 'complete', url: 'https://otter.ai/otter-chat' }
        : { id, status: id >= 3 ? 'loading' : 'complete', url: opened[id - 1].url },
      remove: async id => { removed.push(id); },
    },
    scripting: {
      executeScript: options => {
        argumentsByRun.push(options.args);
        injectionOptions.push(options.injectImmediately);
        injections++;
        if (options.args[0] === null) {
          return Promise.resolve([{ result: { text: 'Recovered answer', thread_url: options.args[2] } }]);
        }
        if (options.args[0] === 'Review this.') return Promise.resolve([{ result: { submitted: true } }]);
        return new Promise(() => {});
      },
    },
  };
  globalThis.chrome = platform;
  let fetchHandler = async () => ({ ok: false, status: 500 });
  const fetchMock = t.mock.method(globalThis, 'fetch', (...args) => fetchHandler(...args));
  t.after(() => {
    fetchMock.mock.restore();
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });
  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  assert.equal(outbound[0].max_timeout_ms, 900_000);
  assert.equal(outbound[0].supports_threads, true);
  assert.equal(outbound[0].supports_progress, true);
  assert.equal(outbound[0].supports_work, true);
  assert.equal(outbound[0].supports_concurrent_reads, true);
  socket.receive({ type: 'ready' });
  socket.receive({ type: 'run', id: 'legacy', prompt: 'Old gateway.', timeout_ms: 285_000 });
  assert.deepEqual(outbound.pop(), { type: 'error', id: 'legacy', code: 'browser_upgrade_required' });
  socket.receive({ type: 'run', mode: 'work', id: 'too-long', prompt: 'Future gateway.', timeout_ms: 950_000 });
  assert.deepEqual(outbound.pop(), { type: 'error', id: 'too-long', code: 'browser_upgrade_required' });
  assert.equal(opened.length, 0);
  socket.receive({ type: 'run', mode: 'work', id: 'first', prompt: 'Review this.', timeout_ms: 285_000 });
  await setImmediate();
  assert.equal(injections, 2);
  const url = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  updated(9, { url });
  updated(1, { url: `${url}&tracking=excluded` });
  assert.deepEqual(outbound.slice(1), [
    { type: 'progress', id: 'first', phase: 'opening_chat' },
    { type: 'progress', id: 'first', phase: 'preparing_message' },
    { type: 'submitted', id: 'first' },
    { type: 'thread', id: 'first', thread_url: url },
  ]);

  const qUuid = '11111111-2222-4333-8444-555555555555';
  const waitReply = async (id, fn) => {
    const start = outbound.length;
    fn();
    for (let i = 0; i < 40; i++) {
      const found = outbound.slice(start).find(item => item.id === id && (item.type === 'result' || item.type === 'error'));
      if (found) return found;
      await setImmediate();
    }
    assert.fail(`Timed out waiting for reply ${id}`);
  };
  const tabsBeforeConcurrent = opened.length;
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      messages_history: {
        messages: [
          { type: 'bot_query', uuid: qUuid, text: 'Concurrent prompt', created_at: 10 },
          { type: 'bot_response', uuid: 'r1', query_message_uuid: qUuid, finished: true, is_error: false, text: 'Direct SW answer', created_at: 11 },
        ],
      },
    }),
  });
  const directReply = await waitReply('concurrent-ok', () => socket.receive({
    type: 'fetch_thread', id: 'concurrent-ok', timeout_ms: 45_000, thread_url: url, query_message_uuid: qUuid,
  }));
  assert.deepEqual(directReply, {
    type: 'result', id: 'concurrent-ok', text: 'Direct SW answer', thread_url: url, matched_turn: true, query_message_uuid: qUuid,
  });
  assert.equal(opened.length, tabsBeforeConcurrent, 'concurrent fetch_thread opens no browser tabs');

  fetchHandler = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      messages_history: {
        messages: [
          { type: 'bot_query', uuid: qUuid, text: 'Streaming', created_at: 10 },
          { type: 'bot_response', uuid: 'r1', query_message_uuid: qUuid, finished: false, is_error: false, text: '', created_at: 11 },
        ],
      },
    }),
  });
  assert.equal((await waitReply('concurrent-gen', () => socket.receive({
    type: 'fetch_thread', id: 'concurrent-gen', timeout_ms: 45_000, thread_url: url, query_message_uuid: qUuid,
  }))).code, 'otter_thread_generating');
  assert.equal((await waitReply('concurrent-missing', () => socket.receive({
    type: 'fetch_thread', id: 'concurrent-missing', timeout_ms: 45_000, thread_url: url, query_message_uuid: '22222222-2222-4333-8444-555555555555',
  }))).code, 'otter_not_submitted');
  fetchHandler = async () => ({ ok: false, status: 401 });
  assert.equal((await waitReply('concurrent-401', () => socket.receive({
    type: 'fetch_thread', id: 'concurrent-401', timeout_ms: 45_000, thread_url: url, query_message_uuid: qUuid,
  }))).code, 'otter_login');
  fetchHandler = async () => ({ ok: false, status: 403 });
  assert.equal((await waitReply('concurrent-403', () => socket.receive({
    type: 'fetch_thread', id: 'concurrent-403', timeout_ms: 45_000, thread_url: url, query_message_uuid: qUuid,
  }))).code, 'otter_thread_unavailable');
  assert.equal(opened.length, tabsBeforeConcurrent);
  fetchHandler = async () => ({ ok: false, status: 500 });

  socket.receive({ type: 'cancel', id: 'first' });
  await setImmediate();
  assert.deepEqual(removed, active ? [1] : []);
  socket.receive({ type: 'run', mode: 'work', id: 'second', prompt: 'Review a different file.', timeout_ms: 285_000 });
  await setImmediate();
  assert.equal(injections, 3);
  socket.receive({ type: 'cancel', id: 'second' });
  await setImmediate();
  assert.deepEqual(removed, active ? [1, 2] : [2]);

  socket.receive({ type: 'run', mode: 'work', id: 'third', prompt: 'Follow up.', timeout_ms: 285_000, thread_url: url });
  await setImmediate();
  socket.receive({ type: 'cancel', id: 'third' });
  await setImmediate();
  assert.equal(opened[2].url, url);
  assert.equal(argumentsByRun[3]?.[2], url, 'begin inspecting the committed chat even while the tab reports loading');
  assert.equal(injectionOptions[3], true);
  assert.deepEqual(removed, active ? [1, 2, 3] : [2]);

  const promptHash = 'a'.repeat(64);
  const tabFallback = await waitReply('read-existing', () => socket.receive({
    type: 'fetch_thread',
    id: 'read-existing',
    timeout_ms: 45_000,
    thread_url: url,
    query_message_uuid: qUuid,
    prompt_sha256: promptHash,
  }));
  assert.deepEqual(argumentsByRun[4]?.[4], { queryMessageUuid: qUuid, promptSha256: promptHash });
  assert.deepEqual(tabFallback, {
    type: 'result', id: 'read-existing', text: 'Recovered answer', thread_url: url,
  });
  assert.deepEqual(removed, active ? [1, 2, 3, 4] : [2, 4]);

  socket.receive({ type: 'run', mode: 'work', id: 'empty-redirect', prompt: 'Follow up.', timeout_ms: 285_000, thread_url: url });
  await setImmediate();
  assert.deepEqual(outbound.at(-1), { type: 'error', id: 'empty-redirect', code: 'otter_thread_empty' });
  assert.equal(injections, 5, 'do not inject the prompt into an empty redirect destination');
  assert.deepEqual(removed, active ? [1, 2, 3, 4, 5] : [2, 4, 5]);
  assert.deepEqual(opened.map(tab => tab.active), Array(5).fill(active));
});
