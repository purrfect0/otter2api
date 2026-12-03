// Chrome serializes this function for the isolated world. All helpers stay inside it.
export async function runInOtter(prompt, deadline, thread = null, runId) {
  const controls = 'button,[role="button"],[role="switch"]';
  const bodySelector = '[class~="prose"],[class*="markdown-content"],[data-testid*="message-content"]';
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const nameOf = element => (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent).trim();
  const root = () => document.querySelector('#main-content, main, [role="main"]');
  const buttons = (node, label) => node ? [...node.querySelectorAll(controls)].filter(element => nameOf(element) === label && visible(element)) : [];
  const button = (node, label) => buttons(node, label).at(-1);
  const enabled = element => element && !element.disabled && element.getAttribute('aria-disabled') !== 'true';
  const composer = () => root()?.querySelector('[role="combobox"][contenteditable="true"], textarea[role="combobox"], [contenteditable="true"][role="textbox"], textarea, [contenteditable="true"]');
  const delay = () => new Promise(resolve => setTimeout(resolve, 240));

  async function until(check, end) {
    while (Date.now() < end) {
      const value = check();
      if (value) return value;
      await delay();
    }
  }

  function insert(editor) {
    editor.focus({ preventScroll: true });
    if (editor instanceof HTMLTextAreaElement) {
      if (editor.value.trim()) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, prompt);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return editor.value === prompt;
    }
    if (editor.textContent.trim()) return false;
    const selection = getSelection();
    selection.collapse(editor, 0);
    if (!document.execCommand('insertText', false, prompt)) return false;
    return Boolean(editor.textContent.trim());
  }

  function responseText(retry) {
    for (let node = retry.parentElement, depth = 0; node && node !== root() && depth < 12; node = node.parentElement, depth++) {
      if (buttons(node, 'Retry response generation').length > 1 || button(node, 'Edit message') || node.contains(composer())) break;
      if (!button(node, 'Copy response')) continue;
      const rendered = [...node.querySelectorAll(bodySelector)].filter(visible).map(item => item.innerText.trim()).find(Boolean);
      if (rendered) return rendered;

      const parts = [];
      function collect(element) {
        if (!visible(element) || element.matches(`${controls},svg,[role="tooltip"],details,[aria-hidden="true"]`)) return;
        if (button(element, 'Show thinking')) {
          if (element.childElementCount < 2) return;
          for (const child of element.children) collect(child);
        } else if (element.querySelector(controls)) {
          for (const child of element.children) collect(child);
        } else {
          const value = element.innerText?.trim();
          if (value) parts.push(value);
        }
      }
      for (const child of node.children) collect(child);
      if (parts.length) return parts.join('\n');
    }
  }

  const expectedThread = thread ? new URL(thread).searchParams.get('threadUUID') : null;
  const atOtterChat = () => location.origin === 'https://otter.ai' && location.pathname === '/otter-chat';
  const atExpectedChat = () => atOtterChat() && new URL(location.href).searchParams.get('threadUUID') === expectedThread;
  const atNewChat = () => atOtterChat() && !new URL(location.href).searchParams.has('threadUUID');

  function showsEmptyChat() {
    const area = root();
    const editor = composer();
    if (!area || !editor || !visible(editor) || document.readyState === 'loading') return false;
    if (['Edit message', 'Copy response', 'Retry response generation', 'Stop streaming'].some(label => button(area, label))) {
      return false;
    }
    if ([...area.querySelectorAll(bodySelector)].some(visible)) return false;
    const send = button(area, 'Send message');
    if (send && !enabled(send) && button(area, 'New chat')) return true;
    return [...area.querySelectorAll('h1,h2,h3,[role="heading"]')].some(heading =>
      visible(heading) && /^let['’]s take a swim through your notes\.?$/i.test(heading.textContent.trim()));
  }

  function savedChatFailure(fallback) {
    const empty = atNewChat() || (atExpectedChat() && showsEmptyChat());
    return { code: empty ? 'otter_thread_empty' : fallback };
  }

  if (!atExpectedChat()) return thread ? savedChatFailure('otter_thread_unavailable') : { code: 'otter_interface' };

  if (prompt === null) {
    const readBy = Math.min(deadline, Date.now() + 25_000);
    return (await until(() => {
      if (!atExpectedChat()) return savedChatFailure('otter_thread_unavailable');
      const area = root();
      if (button(area, 'Stop streaming')) return null;
      const lastTurn = button(area, 'Edit message');
      const retry = button(area, 'Retry response generation');
      // DOCUMENT_POSITION_FOLLOWING is 4. An older answer cannot satisfy an unfinished last turn.
      if (!lastTurn || !retry || !(lastTurn.compareDocumentPosition(retry) & 4)) return null;
      const text = responseText(retry);
      return text && { text, thread_url: location.href };
    }, readBy)) ?? savedChatFailure('otter_thread_pending');
  }

  const idleThread = () => !thread || (atExpectedChat() && !button(root(), 'Stop streaming') &&
    button(root(), 'Edit message') && button(root(), 'Retry response generation'));

  const prepareBy = Math.min(deadline, Date.now() + 22_000);
  const initial = await until(() => {
    const editor = composer();
    return editor && visible(editor) && idleThread() && editor;
  }, prepareBy);
  if (!initial) return thread ? savedChatFailure('otter_thread_unavailable') : { code: 'otter_interface' };

  const selected = toggle => toggle?.getAttribute('aria-checked') === 'true' || toggle?.getAttribute('aria-pressed') === 'true';
  const inWorkMode = () => {
    const area = root();
    const work = button(area, 'Work');
    // The gateway reuses only links created in Work. Otter may hide the toggle in those sessions.
    return work ? selected(work) : Boolean(thread) && !selected(button(area, 'Chat'));
  };
  let clickedWork = false;
  const editor = await until(() => {
    const current = composer();
    if (!current || !visible(current) || !atExpectedChat() || !idleThread()) return;
    if (inWorkMode()) return current;
    const work = button(root(), 'Work');
    if (!thread && !clickedWork && enabled(work)) {
      clickedWork = true;
      work.click();
    }
  }, prepareBy);
  if (!editor || !inWorkMode()) return { code: 'otter_work_unavailable' };
  if (!atExpectedChat() || !idleThread() || !insert(editor)) return { code: 'otter_interface' };

  const submit = await until(() => {
    const candidate = button(root(), 'Send message');
    return enabled(candidate) && candidate;
  }, Math.min(deadline, Date.now() + 8_000));
  if (!submit || !atExpectedChat() || !idleThread()) return { code: 'otter_interface' };
  if (!inWorkMode()) return { code: 'otter_work_unavailable' };
  const oldReplies = new Set(buttons(root(), 'Retry response generation'));
  const previousTurns = thread ? buttons(root(), 'Edit message').length : 0;
  submit.click();

  let previousSample;
  let revision = 0;
  globalThis.otter2apiRun = { id: runId, read() {
    const area = root();
    if (!area || (thread && !atExpectedChat())) return { code: 'otter_thread_unavailable' };
    if (button(area, 'Allow') && area.innerText.includes('Permission needed')) return { code: 'otter_blocked' };
    const replies = buttons(area, 'Retry response generation');
    const streaming = Boolean(button(area, 'Stop streaming'));
    const newTurn = !thread || (replies.length > oldReplies.size && buttons(area, 'Edit message').length > previousTurns);
    const retry = newTurn && (thread ? replies.at(-1) : replies.findLast(item => !oldReplies.has(item)));
    if (retry && !streaming) {
      const text = responseText(retry);
      if (text) return { text, thread_url: location.href };
    }
    const phase = streaming ? 'generating' : retry ? 'reading_response' : 'waiting_for_response';
    const sample = streaming ? (area.innerText ?? '').slice(-4096) : phase;
    if (sample !== previousSample) {
      revision++;
      previousSample = sample;
    }
    return { phase, revision, thread_url: location.href };
  } };
  return { submitted: true };
}

export function readOtterRun(id) {
  const run = globalThis.otter2apiRun;
  return run?.id === id ? run.read() : { code: 'otter_read_lost' };
}
