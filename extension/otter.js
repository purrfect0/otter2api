// Chrome serializes this function for the isolated world. All helpers stay inside it.
export async function runInOtter(prompt, deadline, thread = null, runId, options = null) {
  const controls = 'button,[role="button"],[role="switch"]';
  const bodySelector = '[class~="prose"],[class*="markdown-content"],[data-testid*="message-content"]';
  const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const nameOf = element => (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent).trim();
  const root = () => document.querySelector('#main-content, main, [role="main"]');
  const buttons = (node, label) => node?.querySelectorAll
    ? [...node.querySelectorAll(controls)].filter(element => nameOf(element) === label && visible(element))
    : [];
  const button = (node, label) => buttons(node, label).at(-1);
  const enabled = element => element && !element.disabled && element.getAttribute('aria-disabled') !== 'true';
  const composer = () => root()?.querySelector('[role="combobox"][contenteditable="true"], textarea[role="combobox"], [contenteditable="true"][role="textbox"], textarea, [contenteditable="true"]');
  const delay = () => new Promise(resolve => setTimeout(resolve, 240));
  const cleanThinking = text => text.trim().replace(/^Thinking(?:\.{3}|…)?(?:\s*\n+|$)/, '').trim();

  async function until(check, end) {
    while (Date.now() < end) {
      const value = await check();
      if (value) return value;
      await delay();
    }
  }

  async function sha256Hex(value) {
    if (typeof value !== 'string' || !globalThis.crypto?.subtle) return null;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function fetchHistory(threadUuid, timeoutMs = 0) {
    if (!threadUuid || typeof fetch !== 'function') return null;
    try {
      const signal = timeoutMs > 0 && globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeoutMs) : undefined;
      const res = await fetch(`/forward/api/v1/list_chat_message_history?thread_scope=user_session&page_size=50&thread_uuid=${encodeURIComponent(threadUuid)}`, {
        credentials: 'include',
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const raw = data?.messages_history?.messages;
      if (!Array.isArray(raw)) return null;
      return [...raw].sort((a, b) => (Number(a?.created_at) || 0) - (Number(b?.created_at) || 0));
    } catch {
      return null;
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
      const blocks = [...node.querySelectorAll(bodySelector)].filter(element =>
        visible(element) && !element.closest?.('[data-testid*="thinking"]') && !button(element, 'Show thinking'));
      const topBlocks = blocks.filter((element, _, all) => !all.some(other => other !== element && other.contains?.(element)));
      const rendered = topBlocks
        .map(item => cleanThinking(item.innerText ?? ''))
        .filter(Boolean)
        .join('\n\n');
      if (rendered) return rendered;

      const parts = [];
      function collect(element) {
        if (!visible(element) || element.matches?.(`${controls},svg,[role="tooltip"],details,[aria-hidden="true"],[data-testid*="thinking"]`)) return;
        if (button(element, 'Show thinking')) {
          if (element.childElementCount < 2) return;
          for (const child of element.children) collect(child);
        } else if (element.querySelector?.(controls)) {
          for (const child of element.children) collect(child);
        } else {
          const value = cleanThinking(element.innerText ?? '');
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
    let lastFetch = 0;
    let lastPendingCode = null;
    const result = await until(async () => {
      if (!atExpectedChat()) return savedChatFailure('otter_thread_unavailable');
      const area = root();
      const domStreaming = Boolean(button(area, 'Stop streaming'));
      if (typeof fetch === 'function' && expectedThread && Date.now() - lastFetch >= 1_500) {
        lastFetch = Date.now();
        const messages = await fetchHistory(expectedThread);
        if (Array.isArray(messages)) {
          if (messages.length === 0 && showsEmptyChat()) return { code: 'otter_thread_empty' };
          const queries = messages.filter(m => m?.type === 'bot_query' || m?.type === 'service_query');
          const responses = messages.filter(m => m?.type === 'bot_response');
          if (options?.queryMessageUuid || options?.promptSha256) {
            let targetQuery = options.queryMessageUuid
              ? queries.findLast(q => q.uuid?.toLowerCase() === options.queryMessageUuid.toLowerCase())
              : null;
            if (!targetQuery && options.promptSha256) {
              for (let i = queries.length - 1; i >= 0; i--) {
                const raw = queries[i].text ?? '';
                if (await sha256Hex(raw) === options.promptSha256 || await sha256Hex(raw.trim()) === options.promptSha256) {
                  targetQuery = queries[i];
                  break;
                }
              }
            }
            const targetUuid = targetQuery?.uuid ?? options.queryMessageUuid;
            const match = targetUuid
              ? responses.findLast(r => (r.query_message_uuid ?? r.chat_message_uuid)?.toLowerCase() === targetUuid.toLowerCase())
              : null;
            if (!targetQuery && !match) {
              if (messages.length > 0) return { code: 'otter_not_submitted' };
            } else if (match) {
              if (match.step_blocks?.some(block => block?.type === 'pending_interaction')) return { code: 'otter_blocked' };
              if (!match.finished) {
                lastPendingCode = 'otter_thread_generating';
                return null;
              }
              if (match.is_error) return { code: 'otter_remote_error' };
              const answer = match.text?.trim();
              if (answer) {
                return {
                  text: answer,
                  thread_url: location.href,
                  matched_turn: true,
                  ...(targetUuid ? { query_message_uuid: targetUuid } : {}),
                };
              }
            } else {
              lastPendingCode = domStreaming ? 'otter_thread_generating' : 'otter_thread_pending';
              return null;
            }
          } else {
            const lastQuery = queries.at(-1);
            const lastResponse = responses.at(-1);
            const paired = !lastQuery || !lastResponse
              ? lastResponse
              : ((lastResponse.query_message_uuid ?? lastResponse.chat_message_uuid) === lastQuery.uuid ||
                  (lastResponse.created_at ?? 0) >= (lastQuery.created_at ?? 0))
                ? lastResponse
                : null;
            if (paired?.step_blocks?.some(block => block?.type === 'pending_interaction')) return { code: 'otter_blocked' };
            if (domStreaming || (paired && !paired.finished) || (lastQuery && !paired)) {
              lastPendingCode = domStreaming || (paired && !paired.finished) ? 'otter_thread_generating' : 'otter_thread_pending';
              return null;
            }
            if (paired?.is_error) return { code: 'otter_remote_error' };
            const answer = paired?.finished && paired.text?.trim();
            if (answer) return { text: answer, thread_url: location.href };
          }
        }
      }
      if (domStreaming) {
        lastPendingCode = 'otter_thread_generating';
        return null;
      }
      const lastTurn = button(area, 'Edit message');
      const retry = button(area, 'Retry response generation');
      // DOCUMENT_POSITION_FOLLOWING is 4. An older answer cannot satisfy an unfinished last turn.
      if (!lastTurn || !retry || !(lastTurn.compareDocumentPosition(retry) & 4)) return null;
      const text = responseText(retry);
      return text && { text, thread_url: location.href };
    }, readBy);
    if (result) return result;
    return lastPendingCode === 'otter_thread_generating'
      ? { code: 'otter_thread_generating' }
      : savedChatFailure(lastPendingCode ?? 'otter_thread_pending');
  }

  const idleThread = () => !thread || (atExpectedChat() && !button(root(), 'Stop streaming') &&
    button(root(), 'Edit message') && button(root(), 'Retry response generation'));

  const prepareBy = Math.min(deadline, Date.now() + 22_000);
  const initial = await until(() => {
    const editor = composer();
    return editor && visible(editor) && idleThread() && editor;
  }, prepareBy);
  if (!initial) {
    if (thread && atExpectedChat() && button(root(), 'Stop streaming')) return { code: 'otter_thread_busy' };
    return thread ? savedChatFailure('otter_thread_unavailable') : { code: 'otter_interface' };
  }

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
  let baselineQueryIds = null;
  if (thread && expectedThread && typeof fetch === 'function') {
    try {
      const baselineMessages = await fetchHistory(expectedThread, 2_500);
      if (Array.isArray(baselineMessages)) {
        baselineQueryIds = new Set(
          baselineMessages
            .filter(m => (m?.type === 'bot_query' || m?.type === 'service_query') && uuidPattern.test(m?.uuid ?? ''))
            .map(m => m.uuid.toLowerCase()),
        );
      }
    } catch {
      baselineQueryIds = null;
    }
  }
  document.documentElement?.removeAttribute?.('data-otter2api-query-uuid');
  submit.click();

  const serverState = {
    queryUuid: null,
    fromHook: false,
    active: false,
    stepSig: '',
    terminal: null,
    lastPoll: 0,
    inFlight: false,
    finishWaits: 0,
  };

  async function pollServer(force = false) {
    if (typeof fetch !== 'function' || serverState.inFlight || serverState.terminal) return;
    const currentThread = new URL(location.href).searchParams.get('threadUUID');
    if (!currentThread) return;
    if (!force && Date.now() - serverState.lastPoll < 3_500) return;
    serverState.inFlight = true;
    serverState.lastPoll = Date.now();
    try {
      const messages = await fetchHistory(currentThread);
      if (!Array.isArray(messages)) return;
      const queries = messages.filter(m => m?.type === 'bot_query' || m?.type === 'service_query');
      const responses = messages.filter(m => m?.type === 'bot_response');
      const docUuid = document.documentElement?.getAttribute?.('data-otter2api-query-uuid');
      const area = root();
      if (uuidPattern.test(docUuid ?? '')) {
        serverState.queryUuid = docUuid.toLowerCase();
        serverState.fromHook = true;
      } else if (!serverState.fromHook && baselineQueryIds) {
        const freshQuery = queries.findLast(q => uuidPattern.test(q?.uuid ?? '') && !baselineQueryIds.has(q.uuid.toLowerCase()));
        if (freshQuery) {
          serverState.queryUuid = freshQuery.uuid.toLowerCase();
          serverState.fromHook = true;
        } else {
          const freshUnfinished = responses.findLast(r => {
            const linked = (r?.query_message_uuid ?? r?.chat_message_uuid ?? '').toLowerCase();
            return !r?.finished && uuidPattern.test(linked) && !baselineQueryIds.has(linked);
          });
          if (freshUnfinished) {
            serverState.queryUuid = (freshUnfinished.query_message_uuid ?? freshUnfinished.chat_message_uuid).toLowerCase();
            serverState.fromHook = true;
          }
        }
      }
      if (!serverState.queryUuid) {
        const sawDomNewTurn = !thread || (area && buttons(area, 'Edit message').length > previousTurns);
        if (sawDomNewTurn) {
          const matched = queries.findLast(q => (q.text ?? '').trim() === prompt.trim());
          if (matched?.uuid && uuidPattern.test(matched.uuid)) {
            serverState.queryUuid = matched.uuid.toLowerCase();
          }
        }
      }
      const targetUuid = serverState.queryUuid;
      const response = targetUuid
        ? responses.findLast(r => (r.query_message_uuid ?? r.chat_message_uuid)?.toLowerCase() === targetUuid)
        : (!thread ? responses.at(-1) : null);
      if (!response) return;
      const canFinish = serverState.fromHook || !thread || serverState.active ||
        (area && buttons(area, 'Retry response generation').length > oldReplies.size);
      if (!canFinish && response.finished) return;
      if (response.step_blocks?.some(block => block?.type === 'pending_interaction')) {
        serverState.terminal = { code: 'otter_blocked' };
      } else if (response.finished && response.is_error) {
        serverState.terminal = { code: 'otter_remote_error' };
      } else if (response.finished && response.text?.trim()) {
        serverState.terminal = {
          text: response.text.trim(),
          thread_url: location.href,
          ...(targetUuid ? { query_message_uuid: targetUuid } : {}),
        };
      } else {
        serverState.active = !response.finished;
        serverState.stepSig = `${response.last_modified_at ?? ''}:${(response.step_blocks ?? []).length}:${(response.text ?? '').length}`;
      }
    } finally {
      serverState.inFlight = false;
    }
  }

  let previousSample;
  let revision = 0;
  globalThis.otter2apiRun = { id: runId, read() {
    const docUuid = document.documentElement?.getAttribute?.('data-otter2api-query-uuid');
    if (uuidPattern.test(docUuid ?? '') && (!serverState.queryUuid || !serverState.fromHook)) {
      serverState.queryUuid = docUuid.toLowerCase();
      serverState.fromHook = true;
    }
    if (serverState.terminal) return serverState.terminal;

    const area = root();
    if (!area || (thread && !atExpectedChat())) return { code: 'otter_thread_unavailable' };
    if (button(area, 'Allow') && area.innerText.includes('Permission needed')) return { code: 'otter_blocked' };
    const reconnecting = Boolean(area.querySelector?.('[data-testid="chat-reconnecting-banner"]'));
    const replies = buttons(area, 'Retry response generation');
    const streaming = Boolean(button(area, 'Stop streaming'));
    const newTurn = !thread || (replies.length > oldReplies.size && buttons(area, 'Edit message').length > previousTurns);
    const retry = newTurn && (thread ? replies.at(-1) : replies.findLast(item => !oldReplies.has(item)));

    if (retry && !streaming) {
      if (typeof fetch === 'function' && serverState.finishWaits < 2) {
        serverState.finishWaits++;
        void pollServer(true);
        return {
          phase: 'reading_response',
          revision,
          streaming: !reconnecting,
          ...(serverState.queryUuid ? { query_message_uuid: serverState.queryUuid } : {}),
          thread_url: location.href,
        };
      }
      const text = responseText(retry);
      if (text) {
        return {
          text,
          thread_url: location.href,
          ...(serverState.queryUuid ? { query_message_uuid: serverState.queryUuid } : {}),
        };
      }
    }

    if (typeof fetch === 'function') void pollServer(false);
    const active = Boolean(streaming || serverState.active);
    const phase = streaming ? 'generating' : retry ? 'reading_response' : serverState.active ? 'generating' : 'waiting_for_response';
    const sample = active ? `${(area.innerText ?? '').slice(-4096)}|${serverState.stepSig}` : phase;
    if (sample !== previousSample) {
      revision++;
      previousSample = sample;
    }
    return {
      phase,
      revision,
      streaming: active && !reconnecting,
      ...(serverState.queryUuid ? { query_message_uuid: serverState.queryUuid } : {}),
      thread_url: location.href,
    };
  } };
  const initialDocUuid = document.documentElement?.getAttribute?.('data-otter2api-query-uuid');
  return {
    submitted: true,
    ...(uuidPattern.test(initialDocUuid ?? '') ? { query_message_uuid: initialDocUuid.toLowerCase() } : {}),
  };
}

export function readOtterRun(id) {
  const run = globalThis.otter2apiRun;
  return run?.id === id ? run.read() : { code: 'otter_read_lost' };
}
