import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { cancelOtterRun, clearStagedFiles, readOtterRun, runInOtter, stageFileChunk, triggerNewChatButton, triggerSidebarAiChat } from '../extension/otter.js';

test('new submissions switch to Work or stop before sending', async () => {
  for (const workAvailable of [true, false]) {
    let mode = 'chat';
    let clock = 0;
    const sent = [];
    const visible = { getClientRects: () => [1] };
    const control = (label, checked, click) => ({
      ...visible,
      getAttribute: name => name === 'aria-label' ? label : name === 'aria-checked' ? checked?.() : null,
      click,
    });
    const location = new URL('https://otter.ai/otter-chat');
    class Editor {
      get value() { return this.text ?? ''; }
      set value(value) { this.text = value; }
      getClientRects() { return [1]; }
      focus() {}
      dispatchEvent() {}
    }
    const editor = new Editor();
    const chat = control('Chat', () => String(mode === 'chat'), () => { mode = 'chat'; });
    const work = control('Work', () => String(mode === 'work'), () => { mode = 'work'; });
    const send = control('Send message', null, () => sent.push({ text: editor.value, mode }));
    const main = { querySelector: () => editor, querySelectorAll: () => workAvailable ? [chat, work, send] : [chat, send] };
    const context = createContext({
      location, URL, Event, HTMLTextAreaElement: Editor,
      document: { querySelector: () => main },
      getComputedStyle: () => ({ visibility: 'visible' }),
      Date: { now: () => clock },
      setTimeout: callback => { clock += 240; callback(); },
    });
    const result = await runInContext(`(${runInOtter.toString()})('Review this', 10000, null, 'run')`, context);
    if (workAvailable) {
      assert.equal(result.submitted, true);
      assert.deepEqual(sent, [{ text: 'Review this', mode: 'work' }]);
    } else {
      assert.equal(result.code, 'otter_work_unavailable');
      assert.deepEqual(sent, []);
    }
  }
});

test('a continued chat ignores remounted historical replies and reads the new turn', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const visible = { getClientRects: () => [1] };
  const button = label => ({ ...visible, getAttribute: field => field === 'aria-label' ? label : null });
  const edit = button('Edit message');
  edit.compareDocumentPosition = candidate => candidate === newest ? 4 : 2;
  const send = button('Send message');
  let phase = -2;
  let clock = 0;
  let submitted = 0;

  function retryFor(text) {
    const retry = button('Retry response generation');
    retry.parentElement = {
      contains: () => false,
      querySelectorAll: selector => selector.startsWith('[class~') ?
        [{ ...visible, innerText: text }] : [retry, button('Copy response')],
    };
    return retry;
  }

  class TextArea {
    get value() { return this.text ?? ''; }
    set value(value) { this.text = value; }
    dataset = {};
    getClientRects = visible.getClientRects;
    focus() {}
    dispatchEvent() {}
    querySelector() { return null; }
    getAttribute(field) { return field === 'placeholder' ? 'Ask anything about your conversations' : null; }
  }

  const editor = new TextArea();
  const previous = retryFor('previous answer');
  const remounted = retryFor('previous answer');
  const newest = retryFor('new answer');
  const main = {
    querySelector: () => editor,
    querySelectorAll(selector) {
      if (selector.startsWith('h1')) {
        return phase === -2 ? [{ ...visible, textContent: "Let's take a swim through your notes." }] : [];
      }
      if (phase === -2) return [send];
      const controls = [send, edit, phase < 0 ? previous : remounted];
      if (phase >= 1) controls.push(edit);
      if (phase >= 2) controls.push(newest);
      return controls;
    },
  };
  send.click = () => {
    submitted++;
    assert.equal(editor.value, 'Follow up');
    phase = 0;
  };
  const context = createContext({
    thread,
    location: new URL(thread),
    URL,
    Date: { now: () => clock },
    Event,
    setTimeout: callback => { clock += 240; phase++; callback(); },
    document: { querySelector: () => main },
    getComputedStyle: () => ({ visibility: 'visible' }),
    HTMLTextAreaElement: TextArea,
  });
  const submittedResult = await runInContext(`(${runInOtter.toString()})('Follow up', 10000, thread, 'run')`, context);
  assert.equal(submittedResult.submitted, true);
  const read = () => runInContext(`(${readOtterRun.toString()})('run')`, context);
  assert.equal(read().text, undefined);
  phase = 1;
  assert.equal(read().text, undefined);
  phase = 2;
  const result = read();
  assert.equal(submitted, 1);
  assert.equal(result.text, 'new answer');
  assert.equal(result.thread_url, thread);
  const recovery = await runInContext(`(${runInOtter.toString()})(null, 10000, thread)`, context);
  assert.equal(recovery.text, 'new answer');
  assert.equal(submitted, 1);
});

test('a saved link showing the empty-chat welcome cannot be used to read or send', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const visible = { getClientRects: () => [1] };
  const editor = { ...visible, focus: () => assert.fail('must not enter a prompt in a replacement chat') };
  const control = label => ({ ...visible, getAttribute: () => label });
  const send = { ...control('Send message'), disabled: true, click: () => assert.fail('must not send to a replacement chat') };
  const heading = { ...visible, textContent: "Let's take a swim through your notes." };
  let clock = 0;
  let hasWelcome = true;
  let hasMessageBody = false;
  let hasTurn = false;
  const main = {
    querySelector: () => editor,
    querySelectorAll(selector) {
      if (selector.startsWith('h1')) return hasWelcome ? [heading] : [];
      if (selector.startsWith('[class~')) return hasMessageBody ? [visible] : [];
      return hasTurn ? [send, control('Edit message'), control('Stop streaming')] : [send, control('New chat')];
    },
  };
  const document = { readyState: 'complete', querySelector: () => main };
  const context = createContext({
    thread, document, location: new URL(thread), URL,
    Date: { now: () => clock },
    setTimeout: callback => { clock += 240; callback(); },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  const run = prompt => {
    clock = 0;
    return runInContext(`(${runInOtter.toString()})(${JSON.stringify(prompt)}, 30000, thread, 'run')`, context);
  };
  assert.equal((await run(null)).code, 'otter_thread_empty');
  assert.ok(clock >= 25_000, 'allow the saved history to render before deciding');
  assert.equal((await run('Follow up')).code, 'otter_thread_empty');

  hasWelcome = false;
  assert.equal((await run(null)).code, 'otter_thread_empty');
  hasMessageBody = true;
  assert.equal((await run(null)).code, 'otter_thread_pending');
  hasMessageBody = false;

  hasTurn = true;
  assert.equal((await run(null)).code, 'otter_thread_generating');
  assert.equal((await run('Follow up')).code, 'otter_thread_busy');

  hasTurn = false;
  document.readyState = 'loading';
  assert.equal((await run(null)).code, 'otter_thread_pending');

  context.location = new URL('https://otter.ai/otter-chat');
  assert.equal((await run(null)).code, 'otter_thread_empty');
  assert.equal((await run('Follow up')).code, 'otter_thread_empty');
});

test('a saved chat that has history but renders the welcome screen is reported as not rendered, not empty', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=05d9e381-aa52-496d-b60e-1de408413804';
  const visible = { getClientRects: () => [1] };
  const editor = { ...visible, focus: () => assert.fail('must not type into an unrendered chat') };
  const control = label => ({ ...visible, getAttribute: () => label });
  const send = { ...control('Send message'), disabled: true, click: () => assert.fail('must not send') };
  const heading = { ...visible, textContent: "Let's take a swim through your notes." };
  const main = {
    querySelector: () => editor,
    querySelectorAll: selector => (selector.startsWith('h1') ? [heading] : selector.startsWith('[class~') ? [] : [send, control('New chat')]),
  };
  let clock = 0;
  let history = [{ type: 'bot_query', uuid: 'q1', text: 'Turn 1', created_at: 1 }, { type: 'bot_response', query_message_uuid: 'q1', finished: true, text: 'Answer 1', created_at: 2 }];
  const requested = [];
  const context = createContext({
    thread, location: new URL(thread), URL,
    document: { readyState: 'complete', querySelector: () => main },
    Date: { now: () => clock },
    setTimeout: callback => { clock += 240; callback(); },
    getComputedStyle: () => ({ visibility: 'visible' }),
    fetch: async url => {
      requested.push(String(url));
      return { ok: true, json: async () => ({ messages_history: { messages: history } }) };
    },
  });
  const run = () => {
    clock = 0;
    return runInContext(`(${runInOtter.toString()})('Follow up', 30000, thread, 'run')`, context);
  };
  // Objects come from another vm realm; compare plain copies.
  assert.deepEqual({ ...await run() }, { code: 'otter_thread_unavailable', reason: 'thread_not_rendered' });
  assert.ok(requested.some(url => url.includes('thread_uuid=05d9e381-aa52-496d-b60e-1de408413804')));
  history = [];
  assert.deepEqual({ ...await run() }, { code: 'otter_thread_empty' }, 'a chat without history is still empty');
});

test('main-effort.js always injects reasoning_effort max and extracts UUID variants', async () => {
  const effortScript = readFileSync(new URL('../extension/main-effort.js', import.meta.url), 'utf8');
  const sent = [];
  const attrs = new Map();
  const qUuid1 = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
  const qUuid2 = '11111111-2222-4333-8444-555555555555';
  const qUuid3 = '66666666-7777-4888-8999-AAAAAAAAAAAA';
  const payloads = [
    { message: { uuid: qUuid1 } },
    { query_message_uuid: qUuid2 },
    { chat_message: { uuid: qUuid3 } },
  ];
  let idx = 0;
  const documentElement = {
    getAttribute: name => attrs.get(name) ?? null,
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: name => attrs.delete(name),
  };
  const location = new URL('https://otter.ai/otter-chat');
  const window = {
    location,
    fetch: async (_, init) => {
      sent.push(JSON.parse(init.body));
      const payload = payloads[idx++];
      return { clone: () => ({ json: async () => payload }) };
    },
  };
  const context = createContext({ window, URL, document: { documentElement } });
  runInContext(effortScript, context);
  for (const expectedUuid of [qUuid1, qUuid2, qUuid3]) {
    await window.fetch('https://otter.ai/forward/api/v1/chat/session/s1/message', {
      method: 'POST',
      body: JSON.stringify({ text: 'Hello', mode: 'work', reasoning_effort: 'low' }),
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(attrs.get('data-otter2api-query-uuid'), expectedUuid.toLowerCase());
  }
  assert.deepEqual(sent, Array(3).fill({ text: 'Hello', mode: 'work', reasoning_effort: 'max' }));
});

test('DOM responseText strips Thinking prefix and joins multi-block prose', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const visible = { getClientRects: () => [1] };
  const button = label => ({ ...visible, getAttribute: field => field === 'aria-label' ? label : null });
  const edit = button('Edit message');
  const retry = button('Retry response generation');
  edit.compareDocumentPosition = candidate => candidate === retry ? 4 : 2;
  const block1 = { ...visible, innerText: 'Thinking...\nFirst section' };
  const block2 = { ...visible, innerText: 'Second section' };
  const thinkingOnly = { ...visible, innerText: 'Thinking...' };
  retry.parentElement = {
    contains: () => false,
    querySelectorAll: selector => selector.startsWith('[class~') ? [thinkingOnly, block1, block2] : [retry, button('Copy response')],
  };
  const main = {
    querySelector: () => ({ ...visible }),
    querySelectorAll: selector => selector.startsWith('h1') ? [] : [edit, retry],
  };
  const context = createContext({
    location: new URL(thread),
    URL,
    Date,
    getComputedStyle: () => ({ visibility: 'visible' }),
    setTimeout: callback => callback(),
    document: { readyState: 'complete', querySelector: () => main },
  });
  const result = await runInContext(`(${runInOtter.toString()})(null, ${Date.now() + 10_000}, ${JSON.stringify(thread)})`, context);
  assert.equal(result.text, 'First section\n\nSecond section');
});

test('fetch_thread uses list_chat_message_history for exact turn matching, error detection, and streaming state', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const visible = { getClientRects: () => [1] };
  const main = {
    querySelector: () => ({ ...visible }),
    querySelectorAll: () => [],
  };
  const q1 = '11111111-1111-4111-8111-111111111111';
  const q2 = '22222222-2222-4222-8222-222222222222';
  const q3 = '33333333-3333-4333-8333-333333333333';
  const prompt1 = 'First task in shared thread';
  const prompt1Hash = createHash('sha256').update(prompt1).digest('hex');

  let messages = [
    { type: 'bot_query', uuid: q1, text: prompt1, created_at: 100 },
    { type: 'bot_response', uuid: 'r1', query_message_uuid: q1, finished: true, is_error: false, text: 'Exact answer for turn 1', created_at: 101 },
    { type: 'bot_query', uuid: q2, text: 'Later task', created_at: 200 },
    { type: 'bot_response', uuid: 'r2', query_message_uuid: q2, finished: true, is_error: false, text: 'Newer turn 2 answer', created_at: 201 },
  ];

  const runRead = async (opts, deadlineOffset = 5000) => {
    const context = createContext({
      location: new URL(thread),
      URL,
      Date,
      TextEncoder,
      Uint8Array,
      crypto: webcrypto,
      fetch: async () => ({ ok: true, json: async () => ({ messages_history: { messages } }) }),
      getComputedStyle: () => ({ visibility: 'visible' }),
      setTimeout: callback => callback(),
      document: { readyState: 'complete', querySelector: () => main },
    });
    return runInContext(`(${runInOtter.toString()})(null, ${Date.now() + deadlineOffset}, ${JSON.stringify(thread)}, 'r', ${JSON.stringify(opts)})`, context);
  };

  // Matches historical turn 1 by promptSha256 even after turn 2 exists
  const matchedByHash = await runRead({ promptSha256: prompt1Hash });
  assert.equal(matchedByHash.text, 'Exact answer for turn 1');
  assert.equal(matchedByHash.matched_turn, true);
  assert.equal(matchedByHash.query_message_uuid, q1);

  // Reports otter_not_submitted if prompt does not exist in non-empty history
  const notFound = await runRead({ promptSha256: 'f'.repeat(64) });
  assert.equal(notFound.code, 'otter_not_submitted');

  // Detects remote is_error: true -> otter_remote_error
  messages = [
    { type: 'bot_query', uuid: q3, text: 'Errored turn', created_at: 300 },
    { type: 'bot_response', uuid: 'r3', query_message_uuid: q3, finished: true, is_error: true, text: 'Something went wrong', created_at: 301 },
  ];
  const remoteErr = await runRead({ queryMessageUuid: q3 });
  assert.equal(remoteErr.code, 'otter_remote_error');

  // Detects finished: false -> otter_thread_generating (using short readBy window)
  messages = [
    { type: 'bot_query', uuid: q3, text: 'Streaming turn', created_at: 300 },
    { type: 'bot_response', uuid: 'r3', query_message_uuid: q3, finished: false, is_error: false, text: '', created_at: 301 },
  ];
  const generating = await runRead({ queryMessageUuid: q3 }, 100);
  assert.equal(generating.code, 'otter_thread_generating');
});

test('baselineQueryIds binds an active turn in a shared chat before Edit message renders in DOM', async () => {
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const oldQ = '11111111-1111-4111-8111-111111111111';
  const newQ = '22222222-2222-4222-8222-222222222222';
  const visible = { getClientRects: () => [1] };
  const button = label => ({ ...visible, getAttribute: field => field === 'aria-label' ? label : null });
  const edit = button('Edit message');
  const retry = button('Retry response generation');
  class TextArea {
    get value() { return this.text ?? ''; }
    set value(value) { this.text = value; }
    getClientRects = visible.getClientRects;
    focus() {}
    dispatchEvent() {}
  }
  const editor = new TextArea();
  let submitted = false;
  const send = {
    ...button('Send message'),
    click: () => { submitted = true; },
  };
  const main = {
    querySelector: selector => (selector?.includes('chat-reconnecting') ? null : editor),
    querySelectorAll: selector => selector.startsWith('h1') ? [] : [send, edit, retry],
  };
  let now = 10_000;
  const context = createContext({
    thread,
    location: new URL(thread),
    URL,
    Date: { now: () => now },
    Event,
    setTimeout: callback => { callback(); },
    document: { readyState: 'complete', querySelector: () => main },
    getComputedStyle: () => ({ visibility: 'visible' }),
    HTMLTextAreaElement: TextArea,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        messages_history: {
          messages: submitted
            ? [
                { type: 'bot_query', uuid: oldQ, text: 'Same prompt', created_at: 10 },
                { type: 'bot_response', uuid: 'r1', query_message_uuid: oldQ, finished: true, text: 'Old answer', created_at: 11 },
                { type: 'bot_query', uuid: newQ, text: 'Same prompt', created_at: 20 },
                { type: 'bot_response', uuid: 'r2', query_message_uuid: newQ, finished: false, text: '', created_at: 21, step_blocks: [{ type: 'step', title: 'Reading' }] },
              ]
            : [
                { type: 'bot_query', uuid: oldQ, text: 'Same prompt', created_at: 10 },
                { type: 'bot_response', uuid: 'r1', query_message_uuid: oldQ, finished: true, text: 'Old answer', created_at: 11 },
              ],
        },
      }),
    }),
  });
  const start = await runInContext(`(${runInOtter.toString()})('Same prompt', 30000, thread, 'run-baseline')`, context);
  assert.equal(start.submitted, true);
  now += 4000;
  const firstRead = runInContext(`(${readOtterRun.toString()})('run-baseline')`, context);
  assert.equal(firstRead.text, undefined);
  await new Promise(resolve => setTimeout(resolve, 20));
  now += 4000;
  const boundRead = runInContext(`(${readOtterRun.toString()})('run-baseline')`, context);
  assert.equal(boundRead.query_message_uuid, newQ);
  assert.equal(boundRead.phase, 'generating');
  assert.equal(boundRead.streaming, true);
});

test('retries Work toggle after React hydration and detects classic Express/Advanced shell fast', async () => {
  const visible = { getClientRects: () => [1] };
  let workSelected = false;
  let workClickCount = 0;
  let clock = 0;
  const sent = [];
  class Editor {
    get value() { return this.text ?? ''; }
    set value(v) { this.text = v; }
    getClientRects() { return [1]; }
    focus() {}
    dispatchEvent() {}
  }
  const editor = new Editor();
  const control = (label, checked, click) => ({
    ...visible,
    getAttribute: n => n === 'aria-label' ? label : n === 'aria-checked' ? String(Boolean(checked?.())) : null,
    click,
  });
  const workBtn = control('Work', () => workSelected, () => {
    workClickCount++;
    if (workClickCount >= 2) workSelected = true;
  });
  const sendBtn = control('Send message', () => false, () => sent.push(editor.value));
  const mainWork = { querySelector: s => s?.includes('chat-reconnecting') ? null : editor, querySelectorAll: () => [workBtn, sendBtn] };
  const ctx1 = createContext({
    location: new URL('https://otter.ai/otter-chat'), URL, Event, HTMLTextAreaElement: Editor,
    document: { readyState: 'complete', querySelector: () => mainWork },
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => clock },
    setTimeout: cb => { clock += 500; cb(); },
  });
  const ok = await runInContext(`(${runInOtter.toString()})('Check Work retry', 30000, null, 'retry-work')`, ctx1);
  assert.equal(ok.submitted, true);
  assert.equal(workClickCount, 2);

  // Classic shell with Express + Advanced and no Work button fails fast (~4s) with otter_classic_shell
  let classicClock = 0;
  const express = control('Express', () => false, () => {});
  const adv = control('Advanced', () => true, () => {});
  const mainClassic = { querySelector: s => s?.includes('chat-reconnecting') ? null : editor, querySelectorAll: () => [express, adv, sendBtn] };
  const ctx2 = createContext({
    location: new URL('https://otter.ai/otter-chat'), URL, Event, HTMLTextAreaElement: Editor,
    document: { readyState: 'complete', querySelector: () => mainClassic },
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => classicClock },
    setTimeout: cb => { classicClock += 500; cb(); },
  });
  const classicRes = await runInContext(`(${runInOtter.toString()})('New chat', 30000, null, 'classic-run')`, ctx2);
  assert.equal(classicRes.code, 'otter_classic_shell');
  assert.ok(classicClock < 6_000);
});

test('attaches staged local files via DataTransfer, tracks main-effort /files status, and fails cleanly on upload error', async () => {
  const effortScript = readFileSync(new URL('../extension/main-effort.js', import.meta.url), 'utf8');
  const visible = { getClientRects: () => [1] };
  const attrs = new Map();
  const documentElement = {
    hasAttribute: n => attrs.has(n),
    getAttribute: n => attrs.get(n) ?? null,
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: n => attrs.delete(n),
  };
  let uploadStatus = 'processing';
  let clock = 0;
  class Editor {
    get value() { return this.text ?? ''; }
    set value(v) { this.text = v; }
    getClientRects() { return [1]; }
    focus() {}
    dispatchEvent() {}
  }
  const editor = new Editor();
  let attachedNames = [];
  let submitted = 0;
  let sendBtn;
  const fileInput = {
    files: null,
    dispatchEvent: ev => {
      if (ev.type === 'change') {
        attachedNames = [...fileInput.files].map(f => f.name);
        void mainWindow.fetch('https://otter.ai/forward/api/v1/files', { method: 'POST', body: '{}' });
      }
    },
  };
  const control = (label, checked, click) => ({
    ...visible,
    disabled: false,
    getAttribute: n => n === 'aria-label' ? label : n === 'aria-checked' ? String(Boolean(checked?.())) : null,
    click,
  });
  const workBtn = control('Work', () => true, () => {});
  sendBtn = control('Send message', () => false, () => submitted++);
  Object.defineProperty(sendBtn, 'disabled', { get: () => uploadStatus !== 'ready' });
  const main = {
    querySelector: s => s?.includes('chat-reconnecting') ? null : editor,
    querySelectorAll: () => [workBtn, sendBtn],
  };
  class MockFile {
    constructor(chunks, name, opts) { this.chunks = chunks; this.name = name; this.type = opts?.type; }
  }
  class MockDataTransfer {
    constructor() { this.items = { list: [], add: f => this.items.list.push(f) }; }
    get files() { return this.items.list; }
  }
  const mainWindow = {
    location: new URL('https://otter.ai/otter-chat'),
    fetch: async (url, init) => {
      if (String(url).endsWith('/files') && init?.method === 'POST') {
        return { ok: true, status: 200, clone: () => ({ json: async () => ({ file_id: 'f-remote-1', status: 'processing' }) }) };
      }
      if (String(url).includes('/files/f-remote-1')) {
        return { ok: true, status: 200, clone: () => ({ json: async () => ({ file_id: 'f-remote-1', status: uploadStatus }) }) };
      }
      return { ok: true, status: 200, clone: () => ({ json: async () => ({}) }) };
    },
  };
  const sharedDoc = {
    readyState: 'complete',
    documentElement,
    querySelector: s => (s?.includes('chat-local-file-input') ? fileInput : main),
  };
  runInContext(effortScript, createContext({ window: mainWindow, URL, document: sharedDoc }));

  let ticks = 0;
  let nextUploadStatus = 'ready';
  const ctx = createContext({
    location: new URL('https://otter.ai/otter-chat'),
    URL, Event, HTMLTextAreaElement: Editor, File: MockFile, DataTransfer: MockDataTransfer,
    document: sharedDoc,
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => clock },
    setTimeout: cb => {
      clock += 240;
      if (++ticks === 3) {
        uploadStatus = nextUploadStatus;
        void mainWindow.fetch('https://otter.ai/forward/api/v1/files/f-remote-1', { method: 'GET' });
      }
      cb();
    },
  });
  runInContext(`(${stageFileChunk.toString()})('upload-run', 0, 'ui.png', 'image/png', '${Buffer.from('PNG').toString('base64')}', true, true)`, ctx);
  const res = await runInContext(`(${runInOtter.toString()})('Review screenshot', 30000, null, 'upload-run', { expectFiles: 1 })`, ctx);
  assert.equal(res.submitted, true);
  assert.equal(submitted, 1);
  assert.deepEqual(attachedNames, ['ui.png']);
  assert.equal(ctx.globalThis?.__otter2apiFiles?.['upload-run'], undefined);

  // Now simulate upload error -> fails with otter_upload_failed without clicking Send
  editor.value = '';
  uploadStatus = 'processing';
  nextUploadStatus = 'error';
  ticks = 0;
  submitted = 0;
  runInContext(`(${stageFileChunk.toString()})('upload-fail', 0, 'bad.pdf', 'application/pdf', '${Buffer.from('%PDF').toString('base64')}', true, true)`, ctx);
  const failed = await runInContext(`(${runInOtter.toString()})('Review pdf', 30000, null, 'upload-fail', { expectFiles: 1 })`, ctx);
  assert.equal(failed.code, 'otter_upload_failed');
  assert.equal(submitted, 0);
  runInContext(`(${clearStagedFiles.toString()})('upload-fail')`, ctx);
});

test('main-effort.js tracks WebSocket file_import statuses, source_file_id aliases, and never downgrades terminal status', async () => {
  const effortScript = readFileSync(new URL('../extension/main-effort.js', import.meta.url), 'utf8');
  const attrs = new Map();
  const documentElement = {
    hasAttribute: n => attrs.has(n),
    getAttribute: n => attrs.get(n) ?? null,
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: n => attrs.delete(n),
  };
  let resolvePost;
  const sockets = [];
  class MockWebSocket {
    static OPEN = 1;
    constructor(url) {
      assert.equal(arguments.length, 1, 'must not pass undefined second protocols arg to native WebSocket');
      this.url = url;
      this.listeners = [];
      sockets.push(this);
    }
    addEventListener(type, fn) {
      if (type === 'message') this.listeners.push(fn);
    }
    emit(data) {
      for (const fn of this.listeners) fn({ data: JSON.stringify(data) });
    }
  }
  const mainWindow = {
    location: new URL('https://otter.ai/otter-chat'),
    WebSocket: MockWebSocket,
    fetch: () => new Promise(resolve => { resolvePost = resolve; }),
  };
  runInContext(effortScript, createContext({ window: mainWindow, URL, document: { documentElement } }));
  const ws = new mainWindow.WebSocket('wss://otter.ai/ws/chat');
  assert.equal(mainWindow.WebSocket.OPEN, 1);

  // Start POST /files first (remains in flight while early WS event arrives with source_file_id)
  const postPromise = mainWindow.fetch('https://otter.ai/forward/api/v1/files', { method: 'POST', body: '{}' });
  ws.emit({ type: 'file_import', message: { source_file_id: 'src-1', status: 'success' } });
  assert.deepEqual(JSON.parse(attrs.get('data-otter2api-uploads')), [{ id: 'src-1', status: 'ready' }]);

  // Late POST /files resolves with non-terminal 'uploading' + file_id/source_file_id mapping: must merge & keep 'ready'
  resolvePost({ ok: true, status: 200, clone: () => ({ json: async () => ({ file_id: 'file-1', source_file_id: 'src-1', status: 'uploading' }) }) });
  await postPromise;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(attrs.get('data-otter2api-uploads')), [{ id: 'file-1', status: 'ready' }]);

  // Virus detected over WS via aliased source_file_id maps to 'error'
  ws.emit({ type: 'file_import', message: { source_file_id: 'src-1', status: 'virus_detected' } });
  assert.deepEqual(JSON.parse(attrs.get('data-otter2api-uploads')), [{ id: 'file-1', status: 'error' }]);

  // Reset clears both uploads and aliases
  documentElement.setAttribute('data-otter2api-uploads-reset', '1');
  ws.emit({ type: 'file_import', message: { file_id: 'file-2', status: 'success' } });
  assert.deepEqual(JSON.parse(attrs.get('data-otter2api-uploads')), [{ id: 'file-2', status: 'ready' }]);
});

test('detects closed chat-mode-dropdown-button under interactive readyState and falls back on stable enabled Send message', async () => {
  const effortScript = readFileSync(new URL('../extension/main-effort.js', import.meta.url), 'utf8');
  const visible = { getClientRects: () => [1] };
  class Editor {
    get value() { return this.text ?? ''; }
    set value(v) { this.text = v; }
    getClientRects() { return [1]; }
    focus() {}
    dispatchEvent() {}
  }
  const editor = new Editor();
  const dropdown = {
    ...visible,
    getAttribute: n => (n === 'data-testid' ? 'chat-mode-dropdown-button' : n === 'aria-label' ? 'Chat mode' : null),
  };
  const sendStub = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Send message' : null), click: () => {} };
  const mainClassic = {
    querySelector: s => (s?.includes('chat-reconnecting') ? null : editor),
    querySelectorAll: s => (s?.includes('chat-mode-dropdown-button') ? [dropdown] : [dropdown, sendStub]),
  };
  let classicClock = 0;
  const ctxClassic = createContext({
    location: new URL('https://otter.ai/otter-chat'), URL, Event, HTMLTextAreaElement: Editor,
    document: { readyState: 'interactive', querySelector: () => mainClassic },
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => classicClock },
    setTimeout: cb => { classicClock += 500; cb(); },
  });
  const classicRes = await runInContext(`(${runInOtter.toString()})('Check dropdown', 30000, null, 'dropdown-classic')`, ctxClassic);
  assert.equal(classicRes.code, 'otter_classic_shell');
  assert.ok(classicClock < 6_000);

  // Secondary upload fallback: POST /files succeeds ('processing'), WS silent, Send button stays stably enabled >= 2s after 3s
  const attrs = new Map();
  const documentElement = {
    hasAttribute: n => attrs.has(n),
    getAttribute: n => attrs.get(n) ?? null,
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: n => attrs.delete(n),
  };
  const fileInput = {
    files: null,
    dispatchEvent: ev => {
      if (ev.type === 'change') {
        void mainWindow.fetch('https://otter.ai/forward/api/v1/files', { method: 'POST', body: '{}' });
      }
    },
  };
  const mainWindow = {
    location: new URL('https://otter.ai/otter-chat'),
    fetch: async () => ({ ok: true, status: 200, clone: () => ({ json: async () => ({ file_id: 'f-slow', status: 'processing' }) }) }),
  };
  let submitted = 0;
  let sendEnabled = false;
  let fallbackClock = 0;
  const workBtn = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Work' : n === 'aria-checked' ? 'true' : null) };
  const sendBtn = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Send message' : null), click: () => submitted++ };
  Object.defineProperty(sendBtn, 'disabled', { get: () => !sendEnabled });
  const mainWork = { querySelector: s => (s?.includes('chat-reconnecting') ? null : editor), querySelectorAll: () => [workBtn, sendBtn] };
  const sharedDoc = {
    readyState: 'complete',
    documentElement,
    querySelector: s => (s?.includes('chat-local-file-input') ? fileInput : mainWork),
  };
  runInContext(effortScript, createContext({ window: mainWindow, URL, document: sharedDoc }));

  class MockFile { constructor(c, n, o) { this.chunks = c; this.name = n; this.type = o?.type; } }
  class MockDataTransfer { constructor() { this.items = { list: [], add: f => this.items.list.push(f) }; } get files() { return this.items.list; } }
  editor.value = '';
  const ctxFallback = createContext({
    location: new URL('https://otter.ai/otter-chat'),
    URL, Event, HTMLTextAreaElement: Editor, File: MockFile, DataTransfer: MockDataTransfer,
    document: sharedDoc,
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => fallbackClock },
    setTimeout: cb => {
      fallbackClock += 500;
      if (fallbackClock >= 1_500) sendEnabled = true;
      cb();
    },
  });
  runInContext(`(${stageFileChunk.toString()})('upload-fallback', 0, 'ui.png', 'image/png', '${Buffer.from('PNG').toString('base64')}', true, true)`, ctxFallback);
  const res = await runInContext(`(${runInOtter.toString()})('Fallback upload', 30000, null, 'upload-fallback', { expectFiles: 1 })`, ctxFallback);
  assert.equal(res.submitted, true);
  assert.equal(submitted, 1);
  assert.ok(fallbackClock >= 5_000 && fallbackClock < 10_000);
});

test('triggerSidebarAiChat waits for Clean UI hydration when waitCleanShell=true before clicking', async () => {
  let clock = 0;
  let hydrated = false;
  let clicks = 0;
  let clickTime = -1;
  const visible = { getClientRects: () => [1] };
  const sidebarLink = {
    ...visible,
    tagName: 'A',
    get textContent() { return hydrated ? 'AI Chat' : 'Otter AI Chat'; },
    matches: () => true,
    getAttribute: n => (n === 'href' ? '/otter-chat' : null),
    click: () => {
      clicks++;
      clickTime = clock;
    },
  };
  const doc = {
    body: { querySelectorAll: () => [sidebarLink] },
    querySelector: s => {
      if (s?.includes('chat-local-file-input')) return hydrated ? { tagName: 'INPUT' } : null;
      return null;
    },
    querySelectorAll: s => (s?.includes('otter-chat') ? [sidebarLink] : []),
  };
  const ctx = createContext({
    document: doc,
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => clock },
    setTimeout: cb => {
      clock += 200;
      if (clock >= 1_000) hydrated = true;
      cb();
    },
  });
  const res = await runInContext(`(${triggerSidebarAiChat.toString()})(20000, { waitCleanShell: true })`, ctx);
  assert.equal(res.clicked, true);
  assert.equal(clicks, 1);
  assert.ok(clickTime >= 1_000, 'must wait for Clean UI hydration (AI Chat / chat-local-file-input) before clicking');
});

test('main-effort.js intercepts URL fetch inputs, maps unknown statuses, and cancelOtterRun stops upload submit', async () => {
  const effortScript = readFileSync(new URL('../extension/main-effort.js', import.meta.url), 'utf8');
  const attrs = new Map();
  const sent = [];
  const documentElement = {
    hasAttribute: n => attrs.has(n),
    getAttribute: n => attrs.get(n) ?? null,
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: n => attrs.delete(n),
  };
  let wsInstance;
  class MockWebSocket {
    static OPEN = 1;
    constructor() { this.listeners = []; wsInstance = this; }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    emit(data) { for (const fn of this.listeners) fn({ data: JSON.stringify(data) }); }
  }
  const mainWindow = {
    location: new URL('https://otter.ai/otter-chat'),
    WebSocket: MockWebSocket,
    fetch: async (_, init) => {
      if (init?.body) sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, clone: () => ({ json: async () => ({ file_id: 'f-url-1', status: 'processing', message: { uuid: '11111111-1111-4111-8111-111111111111' } }) }) };
    },
  };
  runInContext(effortScript, createContext({ window: mainWindow, URL, document: { documentElement } }));
  new mainWindow.WebSocket('wss://otter.ai/ws');

  // Test URL object argument to fetch()
  await mainWindow.fetch(new URL('https://otter.ai/forward/api/v1/chat/session/s1/message'), {
    method: 'POST',
    body: JSON.stringify({ text: 'URL fetch', reasoning_effort: 'low' }),
  });
  assert.deepEqual(sent[0], { text: 'URL fetch', reasoning_effort: 'max' });

  // Test unknown upload status mapping -> 'unknown'
  wsInstance.emit({ type: 'file_import', message: { file_id: 'f-unk', status: 'rejected' } });
  assert.deepEqual(JSON.parse(attrs.get('data-otter2api-uploads')), [{ id: 'f-unk', status: 'unknown' }]);

  // Now verify cancelOtterRun stops submit.click() mid-upload and unknown status blocks stable-Send fallback
  attrs.clear();
  const visible = { getClientRects: () => [1] };
  class Editor {
    get value() { return this.text ?? ''; }
    set value(v) { this.text = v; }
    getClientRects() { return [1]; }
    focus() {}
    dispatchEvent() {}
  }
  const editor = new Editor();
  let submitted = 0;
  const workBtn = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Work' : n === 'aria-checked' ? 'true' : null) };
  const sendBtn = { ...visible, disabled: false, getAttribute: n => (n === 'aria-label' ? 'Send message' : null), click: () => submitted++ };
  const fileInput = {
    files: null,
    dispatchEvent: ev => {
      if (ev.type === 'change') {
        attrs.set('data-otter2api-uploads', JSON.stringify([{ id: 'f-unk', status: 'unknown' }]));
      }
    },
  };
  const mainWork = { querySelector: s => (s?.includes('chat-reconnecting') ? null : editor), querySelectorAll: () => [workBtn, sendBtn] };
  const sharedDoc = { readyState: 'complete', documentElement, querySelector: s => (s?.includes('chat-local-file-input') ? fileInput : mainWork) };
  class MockFile { constructor(c, n, o) { this.chunks = c; this.name = n; this.type = o?.type; } }
  class MockDataTransfer { constructor() { this.items = { list: [], add: f => this.items.list.push(f) }; } get files() { return this.items.list; } }
  let clock = 0;
  const ctxCancel = createContext({
    location: new URL('https://otter.ai/otter-chat'),
    URL, Event, HTMLTextAreaElement: Editor, File: MockFile, DataTransfer: MockDataTransfer,
    document: sharedDoc,
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => clock },
    setTimeout: cb => {
      clock += 2_000;
      if (clock === 6_000) {
        // After 6s (past the 5s window), unknown still blocked fallback; now trigger cancel
        runInContext(`(${cancelOtterRun.toString()})('cancel-upload')`, ctxCancel);
      }
      cb();
    },
  });
  runInContext(`(${stageFileChunk.toString()})('cancel-upload', 0, 'ui.png', 'image/png', '${Buffer.from('PNG').toString('base64')}', true, true)`, ctxCancel);
  const canceled = await runInContext(`(${runInOtter.toString()})('Cancel test', 60000, null, 'cancel-upload', { expectFiles: 1 })`, ctxCancel);
  assert.equal(canceled.code, 'client_cancelled');
  assert.equal(submitted, 0);
});

test('triggerNewChatButton skips session-history dropdown ("New chat") and clicks real New chat button', async () => {
  let historyClicked = false;
  let popupClicked = false;
  let disabledClicked = false;
  let newChatClicked = false;
  let clock = 0;
  const visible = { getClientRects: () => [1] };
  const sessionHistoryBtn = {
    ...visible,
    disabled: false,
    textContent: 'New chat',
    getAttribute: n => (n === 'data-testid' ? 'session-history' : null),
    click: () => { historyClicked = true; },
  };
  const popupMenuBtn = {
    ...visible,
    disabled: false,
    textContent: 'New chat',
    getAttribute: n => (n === 'aria-haspopup' ? 'menu' : null),
    click: () => { popupClicked = true; },
  };
  const disabledNewBtn = {
    ...visible,
    disabled: true,
    textContent: 'New',
    getAttribute: n => (n === 'aria-label' ? 'New chat' : null),
    click: () => { disabledClicked = true; },
  };
  const realNewChatBtn = {
    ...visible,
    disabled: false,
    textContent: 'New',
    getAttribute: n => (n === 'data-testid' ? 'button-ghost' : n === 'aria-label' ? 'New chat' : n === 'aria-haspopup' ? 'false' : null),
    click: () => { newChatClicked = true; },
  };
  const ctx = createContext({
    location: new URL('https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111'),
    URL,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [sessionHistoryBtn, popupMenuBtn, disabledNewBtn, realNewChatBtn],
    },
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => clock },
    setTimeout: cb => {
      clock += 500;
      cb();
    },
  });
  const res = await runInContext(`(${triggerNewChatButton.toString()})(30000)`, ctx);
  assert.equal(historyClicked, false, 'must not click session-history dropdown');
  assert.equal(popupClicked, false, 'must not click aria-haspopup=menu button');
  assert.equal(disabledClicked, false, 'must skip disabled matching buttons');
  assert.equal(newChatClicked, true, 'must click enabled real New chat button even with aria-haspopup=false');
  assert.equal(res?.clicked, true);
});

test('triggerSidebarAiChat returns page_not_loaded vs sidebar_not_found reasons and runInOtter distinguishes upload & Work failure reasons', async () => {
  // 1. triggerSidebarAiChat: empty document -> page_not_loaded; mounted shell without link -> sidebar_not_found
  for (const [hasShell, expectedReason] of [[false, 'page_not_loaded'], [true, 'sidebar_not_found']]) {
    let clock = 0;
    const ctx = createContext({
      document: {
        body: { querySelectorAll: () => [] },
        querySelector: s => (hasShell && s?.includes('main') ? { querySelectorAll: () => [] } : null),
        querySelectorAll: () => [],
      },
      getComputedStyle: () => ({ visibility: 'visible' }),
      Date: { now: () => clock },
      setTimeout: cb => { clock += 5_000; cb(); },
    });
    const res = await runInContext(`(${triggerSidebarAiChat.toString()})(25_000, { waitCleanShell: true })`, ctx);
    assert.deepEqual({ ...res }, { clicked: false, reason: expectedReason });
  }

  // 2. Partial upload limit: 3 of 5 ready, activeCount=0, Send enabled -> fast-fails with upload_partial_limit well before 90s
  const makeUploadHarness = (onChange, onAfterClock) => {
    const attrs = new Map();
    const documentElement = {
      hasAttribute: n => attrs.has(n),
      getAttribute: n => attrs.get(n) ?? null,
      setAttribute: (n, v) => attrs.set(n, v),
      removeAttribute: n => attrs.delete(n),
    };
    const visible = { getClientRects: () => [1] };
    class Editor {
      get value() { return this.text ?? ''; }
      set value(v) { this.text = v; }
      getClientRects() { return [1]; }
      focus() {}
      dispatchEvent() {}
    }
    const editor = new Editor();
    let submitted = 0;
    let sendDisabled = false;
    const workBtn = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Work' : n === 'aria-checked' ? 'true' : null) };
    const sendBtn = {
      ...visible,
      get disabled() { return sendDisabled; },
      getAttribute: n => (n === 'aria-label' ? 'Send message' : null),
      click: () => submitted++,
    };
    const fileInput = {
      files: null,
      dispatchEvent: ev => {
        if (ev.type === 'change') onChange?.(attrs);
      },
    };
    const mainWork = { querySelector: s => (s?.includes('chat-reconnecting') ? null : editor), querySelectorAll: () => [workBtn, sendBtn] };
    const doc = { readyState: 'complete', documentElement, querySelector: s => (s?.includes('chat-local-file-input') ? fileInput : mainWork) };
    class MockFile { constructor(c, n, o) { this.chunks = c; this.name = n; this.type = o?.type; } }
    class MockDataTransfer { constructor() { this.items = { list: [], add: f => this.items.list.push(f) }; } get files() { return this.items.list; } }
    let clock = 0;
    const ctx = createContext({
      location: new URL('https://otter.ai/otter-chat'),
      URL, Event, HTMLTextAreaElement: Editor, File: MockFile, DataTransfer: MockDataTransfer,
      document: doc,
      atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
      getComputedStyle: () => ({ visibility: 'visible' }),
      Date: { now: () => clock },
      setTimeout: cb => {
        clock += 3_000;
        onAfterClock?.(clock, attrs);
        cb();
      },
    });
    return { ctx, getClock: () => clock, getSubmitted: () => submitted, setSendDisabled: v => { sendDisabled = v; } };
  };

  // 2a. Expect 5 files, Otter drops 2 and reports only 3 ready -> fails around 15-18s with upload_partial_limit
  const hPartial = makeUploadHarness(attrs => {
    attrs.set('data-otter2api-uploads', JSON.stringify([
      { id: '1', status: 'ready' },
      { id: '2', status: 'ready' },
      { id: '3', status: 'ready' },
    ]));
  });
  for (let i = 0; i < 5; i++) {
    runInContext(`(${stageFileChunk.toString()})('up-partial', ${i}, 'img${i}.png', 'image/png', '${Buffer.from('P').toString('base64')}', true, true)`, hPartial.ctx);
  }
  const partialRes = await runInContext(`(${runInOtter.toString()})('Partial test', 300_000, null, 'up-partial', { expectFiles: 5 })`, hPartial.ctx);
  assert.deepEqual({ ...partialRes }, { code: 'otter_upload_failed', reason: 'upload_partial_limit' });
  assert.ok(hPartial.getClock() < 25_000, `expected fast-fail <25s, took ${hPartial.getClock()}ms`);
  assert.equal(hPartial.getSubmitted(), 0);

  // 2a-bis. Expect 9 files, Otter accepts only 1 ready file while Send stays DISABLED -> must NOT fast-fail as upload_partial_limit prematurely
  const hPartialDisabled = makeUploadHarness(attrs => {
    attrs.set('data-otter2api-uploads', JSON.stringify([{ id: '1', status: 'ready' }]));
  });
  hPartialDisabled.setSendDisabled(true);
  for (let i = 0; i < 9; i++) {
    runInContext(`(${stageFileChunk.toString()})('up-partial-disabled', ${i}, 'b${i}.png', 'image/png', '${Buffer.from('P').toString('base64')}', true, true)`, hPartialDisabled.ctx);
  }
  const partialDisabledRes = await runInContext(`(${runInOtter.toString()})('Partial disabled Send test', 300_000, null, 'up-partial-disabled', { expectFiles: 9 })`, hPartialDisabled.ctx);
  assert.deepEqual({ ...partialDisabledRes }, { code: 'otter_upload_failed', reason: 'upload_timeout' });
  assert.equal(hPartialDisabled.getSubmitted(), 0);

  // 2b. Expect 5 files, 3 ready + 2 still processing at 18s -> MUST NOT fail early, submits once ready at 24s
  const hActive = makeUploadHarness(
    attrs => {
      attrs.set('data-otter2api-uploads', JSON.stringify([
        { id: '1', status: 'ready' },
        { id: '2', status: 'ready' },
        { id: '3', status: 'ready' },
        { id: '4', status: 'processing' },
      ]));
    },
    (clock, attrs) => {
      if (clock === 24_000) {
        attrs.set('data-otter2api-uploads', JSON.stringify([
          { id: '1', status: 'ready' },
          { id: '2', status: 'ready' },
          { id: '3', status: 'ready' },
          { id: '4', status: 'ready' },
          { id: '5', status: 'ready' },
        ]));
      }
    },
  );
  for (let i = 0; i < 5; i++) {
    runInContext(`(${stageFileChunk.toString()})('up-active', ${i}, 'img${i}.png', 'image/png', '${Buffer.from('P').toString('base64')}', true, true)`, hActive.ctx);
  }
  const activeRes = await runInContext(`(${runInOtter.toString()})('Still processing test', 300_000, null, 'up-active', { expectFiles: 5 })`, hActive.ctx);
  assert.equal(activeRes.submitted, true);
  assert.equal(hActive.getSubmitted(), 1);

  // 2c. 0 tracked uploads for 12s -> upload_not_started; error status -> upload_rejected_by_otter
  const hEmpty = makeUploadHarness(() => {});
  runInContext(`(${stageFileChunk.toString()})('up-empty', 0, 'a.png', 'image/png', '${Buffer.from('P').toString('base64')}', true, true)`, hEmpty.ctx);
  assert.deepEqual(
    { ...await runInContext(`(${runInOtter.toString()})('No upload started', 300_000, null, 'up-empty', { expectFiles: 1 })`, hEmpty.ctx) },
    { code: 'otter_upload_failed', reason: 'upload_not_started' },
  );

  const hRej = makeUploadHarness(attrs => {
    attrs.set('data-otter2api-uploads', JSON.stringify([{ id: '1', status: 'error' }]));
  });
  runInContext(`(${stageFileChunk.toString()})('up-rej', 0, 'a.png', 'image/png', '${Buffer.from('P').toString('base64')}', true, true)`, hRej.ctx);
  assert.deepEqual(
    { ...await runInContext(`(${runInOtter.toString()})('Rejected upload', 300_000, null, 'up-rej', { expectFiles: 1 })`, hRej.ctx) },
    { code: 'otter_upload_failed', reason: 'upload_rejected_by_otter' },
  );

  // 3. Work toggle unavailable carries reason: 'work_toggle_unavailable'
  const visible = { getClientRects: () => [1] };
  class Editor {
    get value() { return this.text ?? ''; }
    set value(v) { this.text = v; }
    getClientRects() { return [1]; }
    focus() {}
    dispatchEvent() {}
  }
  const editor = new Editor();
  const chatBtn = { ...visible, getAttribute: n => (n === 'aria-label' ? 'Chat' : n === 'aria-checked' ? 'true' : null) };
  const mainNoWork = { querySelector: () => editor, querySelectorAll: () => [chatBtn] };
  let wClock = 0;
  const ctxNoWork = createContext({
    location: new URL('https://otter.ai/otter-chat'),
    URL, Event, HTMLTextAreaElement: Editor,
    document: { readyState: 'complete', querySelector: () => mainNoWork },
    getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => wClock },
    setTimeout: cb => { wClock += 5_000; cb(); },
  });
  assert.deepEqual(
    { ...await runInContext(`(${runInOtter.toString()})('No work toggle', 30_000, null, 'no-work')`, ctxNoWork) },
    { code: 'otter_work_unavailable', reason: 'work_toggle_unavailable' },
  );
});

test('runInOtter returns right after clicking Send, so its result cannot be lost after the click', () => {
  const source = readFileSync(new URL('../extension/otter.js', import.meta.url), 'utf8');
  const start = source.indexOf('submit.click();');
  const end = source.indexOf('submitted: true,', start);
  assert.ok(start > 0 && end > start);
  const between = source.slice(start, end).replace(/async function pollServer[\s\S]*?\n  }\n/, '');
  // Only nested function bodies (pollServer, read) may await; the straight-line path must not.
  const straight = between.replace(/\{[^{}]*\}/g, '').replace(/\{[^{}]*\}/g, '').replace(/\{[^{}]*\}/g, '')
    .replace(/\{[^{}]*\}/g, '').replace(/\{[^{}]*\}/g, '').replace(/\{[^{}]*\}/g, '');
  assert.doesNotMatch(straight, /\bawait\b/);
});
