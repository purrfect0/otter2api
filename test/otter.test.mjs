import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { readOtterRun, runInOtter } from '../extension/otter.js';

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
