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
        if (options.func?.name === 'cancelOtterRun') return Promise.resolve([{ result: true }]);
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
  assert.equal(outbound[0].supports_files, true);
  assert.equal(outbound[0].max_concurrency, 4);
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
  assert.deepEqual(outbound.at(-1), { type: 'error', id: 'empty-redirect', code: 'otter_thread_empty', sent: false });
  assert.equal(injections, 5, 'do not inject the prompt into an empty redirect destination');
  assert.deepEqual(removed, active ? [1, 2, 3, 4, 5] : [2, 4, 5]);
  assert.deepEqual(opened.map(tab => tab.active), Array(5).fill(active));
});

test('worker executes up to 4 parallel jobs across separate tabs and rejects a 5th with browser_busy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-parallel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test", activateTabs = true;');

  const outbound = [];
  const removed = [];
  const activated = [];
  const pollResolvers = new Map();
  let socket;
  let nextTab = 0;
  let updated;
  const ignored = { addListener() {} };
  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { outbound.push(JSON.parse(data)); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: { addListener(fn) { updated = fn; } },
      create: async () => ({ id: ++nextTab }),
      get: async id => ({ id, status: 'complete', url: 'https://otter.ai/otter-chat' }),
      update: async (id, opts) => { if (opts?.active) activated.push(id); return { id }; },
      remove: async id => { removed.push(id); },
    },
    scripting: {
      executeScript: ({ target, args }) => {
        if (typeof args[0] === 'string' && args[0].startsWith('Prompt ')) {
          const jobId = args[3];
          return Promise.resolve([{ result: { submitted: true, query_message_uuid: `00000000-0000-4000-8000-00000000000${jobId.slice(-1)}` } }]);
        }
        const jobId = args[0];
        return new Promise(resolve => { pollResolvers.set(jobId, { tabId: target.tabId, resolve }); });
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });

  for (let i = 1; i <= 4; i++) {
    socket.receive({ type: 'run', mode: 'work', id: `job-${i}`, prompt: `Prompt ${i}`, timeout_ms: 285_000 });
  }
  for (let tick = 0; tick < 30 && pollResolvers.size < 4; tick++) await setImmediate();
  assert.equal(pollResolvers.size, 4, 'all 4 jobs submitted sequentially and entered parallel monitoring');
  assert.deepEqual(activated, [1, 2, 3, 4]);

  socket.receive({ type: 'run', mode: 'work', id: 'job-5', prompt: 'Prompt 5', timeout_ms: 285_000 });
  await setImmediate();
  assert.deepEqual(outbound.find(m => m.id === 'job-5'), { type: 'error', id: 'job-5', code: 'browser_busy', sent: false });

  const thread2 = 'https://otter.ai/otter-chat?threadUUID=22222222-2222-4222-8222-222222222222';
  updated(2, { url: thread2 });
  assert.ok(outbound.some(m => m.type === 'thread' && m.id === 'job-2' && m.thread_url === thread2));
  assert.ok(!outbound.some(m => m.type === 'thread' && m.id === 'job-1'));

  socket.receive({ type: 'cancel', id: 'job-3' });
  socket.receive({ type: 'run', mode: 'work', id: 'job-6', prompt: 'Prompt 6', timeout_ms: 285_000 });
  for (let tick = 0; tick < 20 && !pollResolvers.has('job-6'); tick++) await setImmediate();
  assert.ok(pollResolvers.has('job-6'), 'cancel frees the worker slot synchronously before removeTab settles');
  assert.deepEqual(removed, [3], 'cancelling job-3 closes only tab 3');

  const thread1 = 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111';
  pollResolvers.get('job-1').resolve([{ result: { text: 'Answer 1', thread_url: thread1 } }]);
  for (let tick = 0; tick < 10; tick++) await setImmediate();
  assert.ok(outbound.some(m => m.type === 'result' && m.id === 'job-1' && m.text === 'Answer 1'));
  assert.deepEqual(removed, [3, 1]);

  socket.receive({ type: 'cancel', id: 'job-2' });
  socket.receive({ type: 'cancel', id: 'job-4' });
  socket.receive({ type: 'cancel', id: 'job-6' });
  for (let tick = 0; tick < 10; tick++) await setImmediate();
  assert.deepEqual(removed.sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('worker verifies Work shell before pulling file chunks over WebSocket and recovers once from classic shell', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-files-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test", activateTabs = true;');

  const outbound = [];
  const calls = [];
  let tabUrl = 'https://otter.ai/otter-chat';
  let socket;
  let recovered = false;
  const ignored = { addListener() {} };
  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) {
      const msg = JSON.parse(data);
      outbound.push(msg);
      if (msg.type === 'file_chunk_req') {
        socket.receive({ type: 'file_chunk_res', req_id: msg.req_id, data_b64: Buffer.from('PNG_BYTES').toString('base64'), bytes: 9, eof: true });
      }
    }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: ignored,
      create: async ({ url }) => { tabUrl = url; return { id: 10 }; },
      get: async () => ({ id: 10, status: 'complete', url: tabUrl }),
      update: async (id, opts) => { if (opts?.url) tabUrl = opts.url; return { id }; },
      remove: async () => {},
    },
    scripting: {
      executeScript: async ({ func, args }) => {
        calls.push({ fn: func.name, args });
        if (func.name === 'runInOtter') {
          if (args[4]?.prepareOnly) {
            if (!recovered) return [{ result: { code: 'otter_classic_shell' } }];
            return [{ result: { ready: true } }];
          }
          if (args[4]?.expectFiles === 1) return [{ result: { submitted: true } }];
          return [{ result: { code: 'unexpected' } }];
        }
        if (func.name === 'triggerSidebarAiChat') {
          recovered = true;
          tabUrl = 'https://otter.ai/otter-chat';
          return [{ result: { clicked: true } }];
        }
        if (func.name === 'readOtterRun') {
          return [{ result: { text: 'Vision answer!', thread_url: 'https://otter.ai/otter-chat?threadUUID=cccccccc-cccc-4ccc-8ccc-cccccccccccc' } }];
        }
        return [{ result: true }];
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });
  socket.receive({
    type: 'run',
    mode: 'work',
    id: 'file-job-1',
    prompt: 'Describe screenshot.',
    timeout_ms: 285_000,
    files: [{ id: 'f1', name: 'screen.png', mime: 'image/png', size: 9 }],
  });

  const deadline = Date.now() + 2_000;
  while (!outbound.some(m => m.id === 'file-job-1' && m.type === 'result')) {
    assert.ok(Date.now() < deadline, 'Expected file-job-1 result');
    await setImmediate();
  }
  const stageIdx = calls.findIndex(c => c.fn === 'stageFileChunk');
  const navIdx = calls.findIndex(c => c.fn === 'triggerSidebarAiChat');
  assert.ok(navIdx !== -1 && stageIdx > navIdx, 'file chunks are only pulled AFTER classic shell recovery confirms Work mode');
  const res = outbound.find(m => m.id === 'file-job-1' && m.type === 'result');
  assert.equal(res.text, 'Vision answer!');
});

test('worker prioritizes seed_thread_url and /chat_sessions work_session over /home even on loading tabs', async t => {
  const seedThread = 'https://otter.ai/otter-chat?threadUUID=dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const apiWorkUuid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const apiWorkThread = `https://otter.ai/otter-chat?threadUUID=${apiWorkUuid}`;
  const outThread = 'https://otter.ai/otter-chat?threadUUID=eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  async function runColdSeedScenario({ useExplicitSeed }) {
    const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-thread-seed-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test";');

    const outbound = [];
    const navUrls = [];
    const sidebarOpts = [];
    let tabUrl = 'https://otter.ai/otter-chat';
    let socket;
    let usedWorkSeed = false;
    const ignored = { addListener() {} };
    t.mock.method(globalThis, 'setInterval', () => undefined);
    const fetchMock = t.mock.method(globalThis, 'fetch', async url => {
      if (String(url).includes('/chat_sessions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              { thread_uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', scope: 'user_session' },
              { thread_uuid: apiWorkUuid, scope: 'work_session' },
            ],
          }),
        };
      }
      return { ok: false, status: 404 };
    });
    const originalSocket = globalThis.WebSocket;
    globalThis.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(data) { outbound.push(JSON.parse(data)); }
      receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
    };
    globalThis.chrome = {
      action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
      alarms: { create: async () => {}, onAlarm: ignored },
      runtime: { onStartup: ignored, onInstalled: ignored },
      tabs: {
        onUpdated: ignored,
        create: async ({ url }) => { tabUrl = url; navUrls.push(url); return { id: 20 }; },
        // Live Otter tabs remain status='loading' (readyState='interactive')
        get: async () => ({ id: 20, status: 'loading', url: tabUrl }),
        update: async (id, opts) => { if (opts?.url) { tabUrl = opts.url; navUrls.push(opts.url); } return { id }; },
        remove: async () => {},
      },
      scripting: {
        executeScript: async ({ func, args }) => {
          if (func.name === 'runInOtter') {
            if (!usedWorkSeed) return [{ result: { code: 'otter_classic_shell' } }];
            return [{ result: { submitted: true } }];
          }
          if (func.name === 'triggerSidebarAiChat') {
            sidebarOpts.push({ url: tabUrl, opts: args[1] ?? null });
            if (tabUrl === seedThread || tabUrl === apiWorkThread) usedWorkSeed = true;
            tabUrl = 'https://otter.ai/otter-chat';
            return [{ result: { clicked: true } }];
          }
          if (func.name === 'readOtterRun') {
            return [{ result: { text: 'Recovered via work seed', thread_url: outThread } }];
          }
          return [{ result: true }];
        },
      },
    };
    try {
      await import(pathToFileURL(join(directory, 'worker.js')).href);
      socket.onopen();
      socket.receive({ type: 'ready' });
      socket.receive({
        type: 'run',
        mode: 'work',
        id: useExplicitSeed ? 'seed-job' : 'discover-job',
        prompt: 'Need Work.',
        ...(useExplicitSeed ? { seed_thread_url: seedThread } : {}),
        timeout_ms: 285_000,
      });
      for (let i = 0; i < 80 && !outbound.some(m => m.type === 'result'); i++) await setImmediate();
      return { result: outbound.find(m => m.type === 'result'), navUrls, sidebarOpts };
    } finally {
      fetchMock.mock.restore();
      globalThis.WebSocket = originalSocket;
      delete globalThis.chrome;
    }
  }

  const discovered = await runColdSeedScenario({ useExplicitSeed: false });
  assert.equal(discovered.result?.text, 'Recovered via work seed');
  assert.ok(discovered.navUrls.includes(apiWorkThread), 'discovers work_session via /chat_sessions when no seed_thread_url is present');
  assert.ok(!discovered.navUrls.includes('https://otter.ai/home'), 'skips broken /home when work_session seed succeeds');
  assert.deepEqual(discovered.sidebarOpts[0], { url: apiWorkThread, opts: { waitCleanShell: true } });

  const explicit = await runColdSeedScenario({ useExplicitSeed: true });
  assert.equal(explicit.result?.text, 'Recovered via work seed');
  assert.ok(explicit.navUrls.includes(seedThread), 'uses explicit seed_thread_url from gateway BEFORE /home or /chat_sessions');
  assert.ok(!explicit.navUrls.includes('https://otter.ai/home'));
  assert.deepEqual(explicit.sidebarOpts[0], { url: seedThread, opts: { waitCleanShell: true } });
});

test('worker recovers from poisoned classic tab using a fresh tab for workSeed, handles M1/M2/M3 fallback & cancel races', async t => {
  const seedThread = 'https://otter.ai/otter-chat?threadUUID=12121212-1212-4212-8212-121212121212';
  const apiFallbackUuid = '99999999-9999-4999-8999-999999999999';
  const apiFallbackThread = `https://otter.ai/otter-chat?threadUUID=${apiFallbackUuid}`;
  const outThread1 = 'https://otter.ai/otter-chat?threadUUID=34343434-3434-4434-8434-343434343434';
  const outThread2 = 'https://otter.ai/otter-chat?threadUUID=56565656-5656-4656-8656-565656565656';
  const outThread3 = 'https://otter.ai/otter-chat?threadUUID=78787878-7878-4878-8878-787878787878';
  const outThread4 = 'https://otter.ai/otter-chat?threadUUID=aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-freshtab-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test";');

  const outbound = [];
  const opened = [];
  const removed = [];
  const tabs = new Map();
  let nextTabId = 0;
  let socket;
  let failSeedRecovery = false;
  let fastPathInterfaceError = false;
  let deferTabCreate = null;
  let activeOutThread = outThread1;
  const ignored = { addListener() {} };

  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/chat_sessions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [{ thread_uuid: apiFallbackUuid, scope: 'user_session' }],
        }),
      };
    }
    return { ok: false, status: 404 };
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { outbound.push(JSON.parse(data)); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: ignored,
      create: async ({ url, active }) => {
        if (deferTabCreate) {
          await new Promise(resolve => { deferTabCreate = resolve; });
        }
        const id = ++nextTabId;
        const tab = { id, url, status: 'complete', poisoned: url === 'https://otter.ai/otter-chat', workReady: false };
        tabs.set(id, tab);
        opened.push({ id, url, active });
        return { id };
      },
      get: async id => {
        const tab = tabs.get(id);
        return tab ? { id: tab.id, status: tab.status, url: tab.url } : null;
      },
      update: async (id, opts) => {
        const tab = tabs.get(id);
        if (tab && opts?.url) tab.url = opts.url;
        return { id };
      },
      remove: async id => {
        removed.push(id);
        tabs.delete(id);
      },
    },
    scripting: {
      executeScript: async ({ target, func }) => {
        const tab = tabs.get(target.tabId);
        if (!tab) return [{ result: { code: 'otter_interface' } }];
        if (func.name === 'runInOtter') {
          if (fastPathInterfaceError && tab.workReady) {
            fastPathInterfaceError = false;
            return [{ result: { code: 'otter_interface' } }];
          }
          if (tab.poisoned || !tab.workReady) return [{ result: { code: 'otter_classic_shell' } }];
          return [{ result: { submitted: true } }];
        }
        if (func.name === 'triggerSidebarAiChat') {
          if (tab.poisoned) {
            tab.url = 'https://otter.ai/otter-chat';
            return [{ result: { clicked: true } }];
          }
          if (failSeedRecovery && tab.url !== 'https://otter.ai/home') {
            return [{ result: { clicked: false } }];
          }
          if (tab.url === seedThread || tab.url === outThread1 || tab.url === outThread2 || tab.url === apiFallbackThread || tab.url === 'https://otter.ai/home') {
            tab.url = 'https://otter.ai/otter-chat';
            tab.workReady = true;
            return [{ result: { clicked: true } }];
          }
          return [{ result: { clicked: false } }];
        }
        if (func.name === 'readOtterRun') {
          return [{ result: { text: `Answer ${activeOutThread}`, thread_url: activeOutThread } }];
        }
        return [{ result: true }];
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });

  const runJob = async (id, outUrl, { omitSeed = false } = {}) => {
    activeOutThread = outUrl;
    const start = outbound.length;
    socket.receive({
      type: 'run',
      mode: 'work',
      id,
      prompt: `Prompt ${id}`,
      ...(omitSeed ? {} : { seed_thread_url: seedThread }),
      timeout_ms: 285_000,
    });
    for (let i = 0; i < 80; i++) {
      const reply = outbound.slice(start).find(m => m.id === id && (m.type === 'result' || m.type === 'error'));
      if (reply) return reply;
      await setImmediate();
    }
    assert.fail(`Timed out waiting for ${id}`);
  };

  // Job 1: /otter-chat (tab 1, poisoned) -> fresh tab 2 (seedThread) -> poisoned tab 1 removed, tab 2 succeeds
  const res1 = await runJob('j1', outThread1);
  assert.equal(res1.type, 'result', `expected result for j1, got ${JSON.stringify(res1)}`);
  assert.deepEqual(opened.map(t => t.url), ['https://otter.ai/otter-chat', seedThread]);
  assert.ok(removed.includes(1) && removed.includes(2));

  // Job 2: fast-path hits pre-submit otter_interface on outThread1 -> marks badSeed, skips CHAT, tries alternate seedThread & succeeds
  fastPathInterfaceError = true;
  const openedBeforeJ2 = opened.length;
  const res2 = await runJob('j2', outThread2);
  assert.equal(res2.type, 'result', `expected result for j2, got ${JSON.stringify(res2)}`);
  assert.deepEqual(opened.slice(openedBeforeJ2).map(t => t.url), [outThread1, seedThread]);

  // Job 3: all seeds fail -> skips already-poisoned CHAT, falls back through seedThread -> /home & succeeds
  failSeedRecovery = true;
  const openedBeforeJ3 = opened.length;
  const res3 = await runJob('j3', outThread3);
  assert.equal(res3.type, 'result', `expected result for j3, got ${JSON.stringify(res3)}`);
  assert.deepEqual(
    opened.slice(openedBeforeJ3).map(t => t.url),
    [outThread2, seedThread, 'https://otter.ai/home'],
  );

  // Job 4: omitSeed + outThread3 fails -> falls back via /chat_sessions (user_session row!) -> /home cleanly
  const openedBeforeJ4 = opened.length;
  const res4 = await runJob('j4', outThread4, { omitSeed: true });
  assert.equal(res4.type, 'result', `expected result for j4, got ${JSON.stringify(res4)}`);
  assert.deepEqual(
    opened.slice(openedBeforeJ4).map(t => t.url),
    [outThread3, apiFallbackThread, 'https://otter.ai/home'],
  );

  // Cancel during pending tabs.create removes newly created tab cleanly without leaking
  deferTabCreate = true;
  socket.receive({ type: 'run', mode: 'work', id: 'j-cancel', prompt: 'Cancel during create', seed_thread_url: outThread4, timeout_ms: 285_000 });
  for (let i = 0; i < 10 && typeof deferTabCreate !== 'function'; i++) await setImmediate();
  const createdBeforeCancel = nextTabId;
  socket.receive({ type: 'cancel', id: 'j-cancel' });
  deferTabCreate();
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.ok(removed.includes(createdBeforeCancel + 1), 'cancelling during chrome.tabs.create must close the newly opened tab');
});

test('worker classifies Chrome error pages, proxy/network errors, login redirects, and injection failures cleanly', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-neterr-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test";');

  const outbound = [];
  const removed = [];
  let nextTabId = 0;
  let currentTabUrl = 'https://otter.ai/otter-chat';
  let scriptOutcome = async () => [{ result: { submitted: true } }];
  let socket;
  const ignored = { addListener() {} };

  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { outbound.push(JSON.parse(data)); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: ignored,
      create: async () => ({ id: ++nextTabId }),
      get: async id => ({ id, status: 'complete', url: currentTabUrl }),
      update: async id => ({ id }),
      remove: async id => { removed.push(id); },
    },
    scripting: {
      executeScript: opts => scriptOutcome(opts),
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });

  const runCase = async (id, tabUrl, fn) => {
    currentTabUrl = tabUrl;
    scriptOutcome = fn;
    const start = outbound.length;
    socket.receive({ type: 'run', mode: 'work', id, prompt: `Case ${id}`, timeout_ms: 285_000 });
    for (let i = 0; i < 80; i++) {
      const reply = outbound.slice(start).find(m => m.id === id && m.type === 'error');
      if (reply) return reply;
      await setImmediate();
    }
    assert.fail(`Timed out waiting for error reply on ${id}`);
  };

  // 1. tab.url is chrome-error://chromewebdata/
  const errChromeUrl = await runCase('c-url', 'chrome-error://chromewebdata/', async () => [{ result: { submitted: true } }]);
  assert.deepEqual(errChromeUrl, { type: 'error', id: 'c-url', code: 'otter_network_error', reason: 'chrome_error_page', sent: false });
  assert.ok(removed.includes(1), 'chrome-error tab must be closed');

  // 2. executeScript rejects on error page / proxy / auth (even with query noise) / closed tab / generic scripting error (including TypeError reading 'proxy')
  for (const [id, errFactory, expected] of [
    ['c-frame-err', () => new Error('Frame with ID 0 is showing error page.'), { code: 'otter_network_error', reason: 'chrome_error_page', sent: false }],
    ['c-chrome-err-access', () => new Error('Cannot access contents of url "chrome-error://chromewebdata/". Extension manifest must request permission.'), { code: 'otter_network_error', reason: 'chrome_error_page', sent: false }],
    ['c-proxy', () => new Error('net::ERR_PROXY_CONNECTION_FAILED'), { code: 'otter_network_error', reason: 'proxy_or_network_error', sent: false }],
    ['c-auth', () => new Error('Cannot access contents of url "https://accounts.google.com/o/oauth2/auth?err_code=1&proxy=0". Extension manifest must request permission.'), { code: 'otter_login', sent: false }],
    ['c-closed', () => new Error('No tab with id: 42.'), { code: 'otter_unavailable', reason: 'tab_closed', sent: false }],
    // An injection that failed for an unknown reason may have run up to the click: never "not sent".
    ['c-proxy-prop', () => new TypeError("Cannot read properties of undefined (reading 'proxy')"), { code: 'otter_read_lost', reason: 'script_injection_failed' }],
    ['c-generic', () => new Error('Unexpected scripting error'), { code: 'otter_read_lost', reason: 'script_injection_failed' }],
    ['c-frame-removed', () => new Error('Frame with ID 0 was removed.'), { code: 'otter_read_lost', reason: 'frame_removed' }],
  ]) {
    const removedBefore = removed.length;
    const reply = await runCase(id, 'https://otter.ai/otter-chat', async () => { throw errFactory(); });
    assert.deepEqual(reply, { type: 'error', id, ...expected });
    assert.ok(removed.length > removedBefore, `tab should close on failure for ${id}`);
  }

  // 3. runInOtter returns { code: 'otter_interface', reason: 'composer_not_found' } (and strips unallowlisted reason)
  const composerReply = await runCase('c-comp', 'https://otter.ai/otter-chat', async () => [{ result: { code: 'otter_interface', reason: 'composer_not_found' } }]);
  assert.deepEqual(composerReply, { type: 'error', id: 'c-comp', code: 'otter_interface', reason: 'composer_not_found', sent: false });
  const badReasonReply = await runCase('c-bad-reason', 'https://otter.ai/otter-chat', async () => [{ result: { code: 'otter_interface', reason: 'untrusted_arbitrary_reason' } }]);
  assert.deepEqual(badReasonReply, { type: 'error', id: 'c-bad-reason', code: 'otter_interface', sent: false });
  // A lost script result (page navigated after Send) is not proof that the prompt was unsent.
  let lostRuns = 0;
  const lostReply = await runCase('c-lost', 'https://otter.ai/otter-chat', async ({ func }) => {
    if (func.name !== 'runInOtter') return [{ result: null }];
    lostRuns++;
    return [{}];
  });
  assert.deepEqual(lostReply, { type: 'error', id: 'c-lost', code: 'otter_answer' });
  assert.equal(lostRuns, 1, 'a lost result never leads to a second runInOtter');

  // 4. Error AFTER submitted=true becomes otter_read_lost (never 'NOT sent' otter_network_error)
  currentTabUrl = 'https://otter.ai/otter-chat';
  scriptOutcome = async ({ func }) => {
    if (func.name === 'runInOtter') return [{ result: { submitted: true } }];
    throw new Error('net::ERR_PROXY_CONNECTION_FAILED');
  };
  const postStart = outbound.length;
  socket.receive({ type: 'run', mode: 'work', id: 'c-after-submit', prompt: 'Submitted then drop', timeout_ms: 285_000 });
  let afterSubmitReply;
  for (let i = 0; i < 80; i++) {
    afterSubmitReply = outbound.slice(postStart).find(m => m.id === 'c-after-submit' && m.type === 'error');
    if (afterSubmitReply) break;
    await setImmediate();
  }
  assert.deepEqual(afterSubmitReply, { type: 'error', id: 'c-after-submit', code: 'otter_read_lost', reason: 'proxy_or_network_error' });

  // 5. handleFetchThread when fetch throws TypeError('Failed to fetch') during an active job emits otter_read_lost (never otter_network_error)
  currentTabUrl = 'https://otter.ai/otter-chat';
  scriptOutcome = async () => new Promise(() => {}); // keep c-active-hold open so activeJobs.size > 0
  socket.receive({ type: 'run', mode: 'work', id: 'c-active-hold', prompt: 'Hold slot', timeout_ms: 285_000 });
  for (let i = 0; i < 20 && !outbound.some(m => m.id === 'c-active-hold' && m.phase === 'preparing_message'); i++) await setImmediate();

  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const readStart = outbound.length;
  socket.receive({
    type: 'fetch_thread',
    id: 'c-read-neterr',
    timeout_ms: 45_000,
    thread_url: 'https://otter.ai/otter-chat?threadUUID=12121212-1212-4212-8212-121212121212',
  });
  let readErr;
  for (let i = 0; i < 40; i++) {
    readErr = outbound.slice(readStart).find(m => m.id === 'c-read-neterr' && m.type === 'error');
    if (readErr) break;
    await setImmediate();
  }
  assert.deepEqual(readErr, { type: 'error', id: 'c-read-neterr', code: 'otter_read_lost', reason: 'proxy_or_network_error' });
  socket.receive({ type: 'cancel', id: 'c-active-hold' });
  await setImmediate();

  // 6. recoverClassicShell seeing chrome-error:// aborts immediately without putting seedThread into badSeeds
  const seedThread = 'https://otter.ai/otter-chat?threadUUID=abababab-abab-4bab-8bab-abababababab';
  let navStage = 0;
  currentTabUrl = 'https://otter.ai/otter-chat';
  globalThis.chrome.tabs.get = async id => ({
    id,
    status: 'complete',
    url: navStage === 0 ? 'https://otter.ai/otter-chat' : (navStage === 1 ? 'chrome-error://chromewebdata/' : (navStage === 2 ? seedThread : 'https://otter.ai/otter-chat')),
  });
  const seedOpened = [];
  globalThis.chrome.tabs.create = async ({ url }) => {
    const id = ++nextTabId;
    seedOpened.push(url);
    if (url === seedThread && navStage >= 2) navStage = 2;
    return { id };
  };
  scriptOutcome = async ({ func }) => {
    if (func.name === 'runInOtter') {
      if (navStage === 0) {
        navStage = 1;
        return [{ result: { code: 'otter_classic_shell' } }];
      }
      return [{ result: { submitted: true } }];
    }
    if (func.name === 'triggerSidebarAiChat') {
      navStage = 3;
      return [{ result: { clicked: true } }];
    }
    if (func.name === 'readOtterRun') {
      return [{ result: { text: 'Seed recovered after VPN back', thread_url: seedThread } }];
    }
    return [{ result: true }];
  };
  const recNetStart = outbound.length;
  socket.receive({ type: 'run', mode: 'work', id: 'c-rec-neterr', prompt: 'Drop during seed', seed_thread_url: seedThread, timeout_ms: 285_000 });
  let recNetErr;
  for (let i = 0; i < 80; i++) {
    recNetErr = outbound.slice(recNetStart).find(m => m.id === 'c-rec-neterr' && m.type === 'error');
    if (recNetErr) break;
    await setImmediate();
  }
  assert.deepEqual(recNetErr, { type: 'error', id: 'c-rec-neterr', code: 'otter_network_error', reason: 'chrome_error_page', sent: false });

  // Now network returns: fast-path STILL has seedThread (was NOT poisoned in badSeeds!) and succeeds
  navStage = 2;
  const afterNetStart = outbound.length;
  socket.receive({ type: 'run', mode: 'work', id: 'c-rec-ok', prompt: 'Network restored', seed_thread_url: seedThread, timeout_ms: 285_000 });
  let afterNetOk;
  for (let i = 0; i < 80; i++) {
    afterNetOk = outbound.slice(afterNetStart).find(m => m.id === 'c-rec-ok' && m.type === 'result');
    if (afterNetOk) break;
    await setImmediate();
  }
  assert.equal(afterNetOk?.text, 'Seed recovered after VPN back');
  assert.equal(seedOpened.at(-1), seedThread, 'seedThread must NOT be marked bad on network error');
});

test('worker skips clearStagedFiles when closing tab, bounds clearStagedFiles wait when keeping tab, and passes injectImmediately on cancel', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-finally-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test";');

  const outbound = [];
  const removed = [];
  const scriptCalls = [];
  let socket;
  let nextTabId = 0;
  let clearMode = 'hang';
  let submitOutcome = [{ result: { code: 'otter_interface', reason: 'send_button_unavailable' } }];
  const ignored = { addListener() {} };

  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) {
      const msg = JSON.parse(data);
      outbound.push(msg);
      if (msg.type === 'file_chunk_req') {
        socket.receive({ type: 'file_chunk_res', req_id: msg.req_id, data_b64: Buffer.from('A').toString('base64'), bytes: 1, eof: true });
      }
    }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: ignored,
      create: async () => ({ id: ++nextTabId }),
      get: async id => ({ id, status: 'complete', url: id >= 2 ? 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111' : 'https://otter.ai/otter-chat' }),
      update: async id => ({ id }),
      remove: async id => { removed.push(id); },
    },
    scripting: {
      executeScript: opts => {
        scriptCalls.push({ fn: opts.func?.name, injectImmediately: opts.injectImmediately });
        if (opts.func?.name === 'clearStagedFiles' && clearMode === 'hang') {
          return new Promise(() => {});
        }
        if (opts.func?.name === 'runInOtter') {
          if (opts.args[4]?.prepareOnly) return Promise.resolve([{ result: { ready: true } }]);
          if (opts.args[4]?.expectFiles === 1 || opts.args[0] === 'Cancel me') return Promise.resolve(submitOutcome);
        }
        return Promise.resolve([{ result: true }]);
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });

  // 1. New chat (shouldCloseTab=true on !job.thread): clearStagedFiles MUST NOT run; closes tab and replies fast even if executeScript hangs
  const errStart = outbound.length;
  socket.receive({
    type: 'run', mode: 'work', id: 'hang-close', prompt: 'Close tab case', timeout_ms: 285_000,
    files: [{ id: 'f1', name: 'diff.txt', mime: 'text/plain', size: 1 }],
  });
  let closeReply;
  for (let i = 0; i < 60; i++) {
    closeReply = outbound.slice(errStart).find(m => m.id === 'hang-close' && m.type === 'error');
    if (closeReply) break;
    await setImmediate();
  }
  assert.deepEqual(closeReply, { type: 'error', id: 'hang-close', code: 'otter_interface', reason: 'send_button_unavailable', sent: false });
  assert.ok(removed.includes(1), 'new-chat failure tab must be closed');
  assert.equal(scriptCalls.some(c => c.fn === 'clearStagedFiles'), false, 'must skip clearStagedFiles when tab is closed');

  // 2. Existing thread (shouldCloseTab=false on otter_interface): clearStagedFiles runs with injectImmediately=true and does not hang past bounded timeout
  const threadUrlValue = 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111';
  const keepStart = outbound.length;
  socket.receive({
    type: 'run', mode: 'work', id: 'hang-keep', prompt: 'Keep tab case', thread_url: threadUrlValue, timeout_ms: 285_000,
    files: [{ id: 'f1', name: 'diff.txt', mime: 'text/plain', size: 1 }],
  });
  let keepReply;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    keepReply = outbound.slice(keepStart).find(m => m.id === 'hang-keep' && m.type === 'error');
    if (keepReply) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.deepEqual(keepReply, { type: 'error', id: 'hang-keep', code: 'otter_interface', reason: 'send_button_unavailable', sent: false });
  assert.equal(removed.includes(2), false, 'existing thread non-closing failure keeps tab open');
  const clearCall = scriptCalls.find(c => c.fn === 'clearStagedFiles');
  assert.equal(clearCall?.injectImmediately, true, 'clearStagedFiles must pass injectImmediately: true');

  // 3. cancelOtterRun also uses injectImmediately: true
  const runsBeforeCancel = scriptCalls.filter(c => c.fn === 'runInOtter').length;
  submitOutcome = new Promise(() => {});
  socket.receive({
    type: 'run', mode: 'work', id: 'cancel-immed', prompt: 'Cancel me', thread_url: threadUrlValue, timeout_ms: 285_000,
  });
  for (let i = 0; i < 40 && scriptCalls.filter(c => c.fn === 'runInOtter').length < runsBeforeCancel + 1; i++) await setImmediate();
  socket.receive({ type: 'cancel', id: 'cancel-immed' });
  await setImmediate();
  const cancelCall = scriptCalls.find(c => c.fn === 'cancelOtterRun');
  assert.equal(cancelCall?.injectImmediately, true, 'cancelOtterRun must pass injectImmediately: true');
});

test('worker detects login redirects in waitTabPath, keeps badSeeds clean on transient page_not_loaded, and reports recovery reasons + progress', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'otter2api-worker-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../extension/', import.meta.url), directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'pairing.js'), 'export const endpoint = "ws://local/worker", token = "test";');

  const seedThread = 'https://otter.ai/otter-chat?threadUUID=dededede-dede-4ded-8ded-dededededede';
  const outbound = [];
  const opened = [];
  const currentTabUrls = new Map();
  let nextTabId = 0;
  let socket;
  let scenario = 'login_otter';
  let oauthHopsRemaining = 0;
  let releasePendingSidebar = null;
  const ignored = { addListener() {} };

  t.mock.method(globalThis, 'setInterval', () => undefined);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { outbound.push(JSON.parse(data)); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  globalThis.chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {}, onClicked: ignored },
    alarms: { create: async () => {}, onAlarm: ignored },
    runtime: { onStartup: ignored, onInstalled: ignored },
    tabs: {
      onUpdated: ignored,
      create: async ({ url }) => { const id = ++nextTabId; opened.push({ id, url }); currentTabUrls.set(id, url); return { id }; },
      get: async id => {
        const openedUrl = currentTabUrls.get(id);
        if (openedUrl === 'https://otter.ai/otter-chat') return { id, status: 'complete', url: openedUrl };
        if (scenario === 'oauth_hop' && oauthHopsRemaining > 0) {
          oauthHopsRemaining--;
          return { id, status: 'complete', url: 'https://otter.ai/oauth/callback' };
        }
        if (scenario === 'login_otter') return { id, status: 'complete', url: 'https://otter.ai/signin' };
        if (scenario === 'login_google') return { id, status: 'complete', url: 'https://accounts.google.com/o/oauth2/auth' };
        return { id, status: 'complete', url: openedUrl };
      },
      update: async id => ({ id }),
      remove: async () => {},
    },
    scripting: {
      executeScript: async ({ func, target }) => {
        const openedUrl = currentTabUrls.get(target.tabId);
        if (func.name === 'runInOtter') {
          if (openedUrl === 'https://otter.ai/otter-chat' && scenario !== 'recovered' && scenario !== 'oauth_hop') {
            return [{ result: { code: 'otter_classic_shell' } }];
          }
          return [{ result: { submitted: true } }];
        }
        if (func.name === 'triggerSidebarAiChat') {
          if (scenario === 'transient_not_loaded') return [{ result: { clicked: false, reason: 'page_not_loaded' } }];
          if (scenario === 'sidebar_missing') return [{ result: { clicked: false, reason: 'sidebar_not_found' } }];
          if (scenario === 'cancel_during_fastrec') {
            return new Promise(resolve => { releasePendingSidebar = () => resolve([{ result: { clicked: false } }]); });
          }
          if (scenario === 'recovered' || scenario === 'oauth_hop') {
            currentTabUrls.set(target.tabId, 'https://otter.ai/otter-chat');
            return [{ result: { clicked: true } }];
          }
        }
        if (func.name === 'readOtterRun') {
          return [{ result: { text: 'Recovered answer', thread_url: seedThread } }];
        }
        return [{ result: true }];
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    delete globalThis.chrome;
  });

  await import(pathToFileURL(join(directory, 'worker.js')).href);
  socket.onopen();
  socket.receive({ type: 'ready' });

  const runPrompt = async (id, waitType = 'error') => {
    const start = outbound.length;
    socket.receive({ type: 'run', mode: 'work', id, prompt: `Job ${id}`, seed_thread_url: seedThread, timeout_ms: 285_000 });
    const deadline = Date.now() + 3_000;
    for (let i = 0; Date.now() < deadline; i++) {
      const msg = outbound.slice(start).find(m => m.id === id && m.type === waitType);
      if (msg) return { reply: msg, events: outbound.slice(start).filter(m => m.id === id) };
      if (i < 25) await setImmediate();
      else await new Promise(r => setTimeout(r, 20));
    }
    assert.fail(`Timed out waiting for ${id}`);
  };

  // 1. Login redirect during seed recovery -> otter_login (never otter_work_unavailable)
  scenario = 'login_otter';
  assert.deepEqual((await runPrompt('rec-login-1')).reply, { type: 'error', id: 'rec-login-1', code: 'otter_login', sent: false });
  scenario = 'login_google';
  assert.deepEqual((await runPrompt('rec-login-2')).reply, { type: 'error', id: 'rec-login-2', code: 'otter_login', sent: false });

  // 2. Transient page_not_loaded across all attempts -> otter_unavailable + page_not_loaded, seed NOT poisoned, preparing_message refreshed
  scenario = 'transient_not_loaded';
  const transient = await runPrompt('rec-not-loaded');
  assert.deepEqual(transient.reply, { type: 'error', id: 'rec-not-loaded', code: 'otter_unavailable', reason: 'page_not_loaded', sent: false });
  const prepCount = transient.events.filter(e => e.type === 'progress' && e.phase === 'preparing_message').length;
  assert.ok(prepCount >= 2, `expected refreshed preparing_message progress events, got ${prepCount}`);

  // 3. Seed STILL usable when Otter becomes responsive on next job
  scenario = 'recovered';
  const openedBeforeOk = opened.length;
  const okRun = await runPrompt('rec-now-ok', 'result');
  assert.equal(okRun.reply.text, 'Recovered answer');
  assert.ok(opened.slice(openedBeforeOk).some(o => o.url === seedThread), 'seedThread must NOT be marked bad on page_not_loaded');

  // 3b. Transient /oauth/callback hop on otter.ai does NOT false-trigger otter_login
  scenario = 'oauth_hop';
  oauthHopsRemaining = 1;
  const oauthRun = await runPrompt('rec-oauth-ok', 'result');
  assert.equal(oauthRun.reply.text, 'Recovered answer');

  // 3c. Cancelling mid-fastRec does NOT mark healthy seedThread as bad in badSeeds
  scenario = 'cancel_during_fastrec';
  socket.receive({ type: 'run', mode: 'work', id: 'rec-cancel-fast', prompt: 'Cancel mid fast', seed_thread_url: seedThread, timeout_ms: 285_000 });
  for (let i = 0; i < 40 && !releasePendingSidebar; i++) await setImmediate();
  assert.ok(releasePendingSidebar, 'expected pending fast-seed sidebar recovery');
  socket.receive({ type: 'cancel', id: 'rec-cancel-fast' });
  releasePendingSidebar();
  releasePendingSidebar = null;
  for (let i = 0; i < 10; i++) await setImmediate();

  scenario = 'recovered';
  const openedAfterCancel = opened.length;
  const afterCancelRun = await runPrompt('rec-after-cancel-fast', 'result');
  assert.equal(afterCancelRun.reply.text, 'Recovered answer');
  assert.equal(opened.slice(openedAfterCancel)[0]?.url, seedThread, 'cancelling fastRec must NOT poison seedThread or force /otter-chat first');

  // 4. Non-transient sidebar_not_found -> otter_work_unavailable with reason sidebar_not_found
  scenario = 'sidebar_missing';
  const missing = await runPrompt('rec-sidebar-missing');
  assert.deepEqual(missing.reply, { type: 'error', id: 'rec-sidebar-missing', code: 'otter_work_unavailable', reason: 'sidebar_not_found', sent: false });
});
