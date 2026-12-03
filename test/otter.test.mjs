import assert from 'node:assert/strict';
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
  assert.equal((await run(null)).code, 'otter_thread_pending');
  assert.equal((await run('Follow up')).code, 'otter_thread_unavailable');

  hasTurn = false;
  document.readyState = 'loading';
  assert.equal((await run(null)).code, 'otter_thread_pending');

  context.location = new URL('https://otter.ai/otter-chat');
  assert.equal((await run(null)).code, 'otter_thread_empty');
  assert.equal((await run('Follow up')).code, 'otter_thread_empty');
});
