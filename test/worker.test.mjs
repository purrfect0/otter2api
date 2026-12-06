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
  assert.deepEqual(outbound.at(-1), { type: 'error', id: 'empty-redirect', code: 'otter_thread_empty' });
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
  assert.deepEqual(outbound.find(m => m.id === 'job-5'), { type: 'error', id: 'job-5', code: 'browser_busy' });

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
