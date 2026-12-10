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
  const byTestId = (node, id) => {
    if (!node?.querySelectorAll) return null;
    return [...node.querySelectorAll(`[data-testid="${id}"]`)]
      .find(el => el.getAttribute?.('data-testid') === id && visible(el)) ?? null;
  };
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

  async function savedChatFailure(fallback) {
    const empty = atNewChat() || (atExpectedChat() && showsEmptyChat());
    if (!empty) return { code: fallback };
    // A slow tab can show the new-chat screen for a chat that has history. Ask the history API
    // before declaring the chat empty, so the agent does not abandon a live conversation.
    if (expectedThread) {
      const messages = await fetchHistory(expectedThread, 5_000);
      if (Array.isArray(messages) && messages.length > 0) return { code: 'otter_thread_unavailable', reason: 'thread_not_rendered' };
    }
    return { code: 'otter_thread_empty' };
  }

  if (!atExpectedChat()) return thread ? await savedChatFailure('otter_thread_unavailable') : { code: 'otter_interface', reason: 'unexpected_chat_url' };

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
      : await savedChatFailure(lastPendingCode ?? 'otter_thread_pending');
  }

  const idleThread = () => !thread || (atExpectedChat() && !button(root(), 'Stop streaming') &&
    button(root(), 'Edit message') && button(root(), 'Retry response generation'));

  const cleanNewThreadDom = () => thread || (atNewChat() &&
    !button(root(), 'Edit message') && !button(root(), 'Retry response generation'));

  const prepareBy = Math.min(deadline, Date.now() + 22_000);
  const initial = await until(() => {
    const editor = composer();
    return editor && visible(editor) && idleThread() && editor;
  }, prepareBy);
  if (!initial) {
    if (thread && atExpectedChat() && button(root(), 'Stop streaming')) return { code: 'otter_thread_busy' };
    return thread ? await savedChatFailure('otter_thread_unavailable') : { code: 'otter_interface', reason: 'composer_not_found' };
  }

  const selected = toggle => {
    const checked = toggle?.getAttribute('aria-checked');
    const pressed = toggle?.getAttribute('aria-pressed');
    const ariaSelected = toggle?.getAttribute('aria-selected');
    const state = toggle?.getAttribute('data-state');
    return checked === 'true' || pressed === 'true' || ariaSelected === 'true' || state === 'on' || state === 'active';
  };
  const workButton = area => byTestId(area, 'chat-mode-work') ?? button(area, 'Work');
  const chatButton = area => byTestId(area, 'chat-mode-chat') ?? button(area, 'Chat');
  const inWorkMode = () => {
    const area = root();
    const work = workButton(area);
    // The gateway reuses only links created in Work. Otter may hide the toggle in those sessions.
    return work ? selected(work) : Boolean(thread) && !selected(chatButton(area));
  };
  const isClassicUi = area => Boolean(
    !thread && area && !workButton(area) &&
    (byTestId(area, 'chat-mode-dropdown-button') || byTestId(area, 'chat-mode-advanced') || button(area, 'Express') || button(area, 'Advanced')),
  );
  let lastWorkClick = -2_000;
  let workClicks = 0;
  let classicSince = 0;
  let classicDetected = false;
  const editor = await until(() => {
    const current = composer();
    const area = root();
    if (!current || !visible(current) || !atExpectedChat() || !idleThread()) {
      classicSince = 0;
      return;
    }
    if (inWorkMode()) return current;
    if (document.readyState !== 'loading' && isClassicUi(area)) {
      if (!classicSince) classicSince = Date.now();
      if (Date.now() - classicSince >= 4_000) {
        classicDetected = true;
        return current;
      }
    } else {
      classicSince = 0;
    }
    const work = workButton(area);
    const nowMs = Date.now();
    if (!thread && work && enabled(work) && workClicks < 3 && nowMs - lastWorkClick >= 1_500) {
      lastWorkClick = nowMs;
      workClicks++;
      work.click();
    }
  }, prepareBy);
  if (classicDetected) {
    if (globalThis.__otter2apiFiles) delete globalThis.__otter2apiFiles[runId];
    return { code: 'otter_classic_shell' };
  }
  if (!editor || !inWorkMode() || !cleanNewThreadDom()) {
    if (globalThis.__otter2apiFiles) delete globalThis.__otter2apiFiles[runId];
    return thread || cleanNewThreadDom()
      ? { code: 'otter_work_unavailable', reason: 'work_toggle_unavailable' }
      : { code: 'otter_interface', reason: 'dirty_new_chat_dom' };
  }
  if (options?.prepareOnly) return { ready: true };

  const expectFiles = Number.isInteger(options?.expectFiles) ? options.expectFiles : 0;
  const isCancelled = () => Boolean(globalThis.__otter2apiCancelled?.[runId]);
  let activeEditor = editor;
  let submit;
  try {
    if (isCancelled()) return { code: 'client_cancelled' };
    if (expectFiles > 0) {
      const staged = globalThis.__otter2apiFiles?.[runId];
      if (!Array.isArray(staged) || staged.length !== expectFiles || staged.some(item => !item?.ready || !Array.isArray(item.chunks))) {
        return { code: 'otter_upload_failed', reason: 'upload_staging_incomplete' };
      }
      const findFileInput = () => document.querySelector?.('input[data-testid="chat-local-file-input"], input[type="file"][data-testid*="local-file"]');
      const fileInput = await until(() => findFileInput(), Math.min(deadline, Date.now() + 10_000));
      if (!fileInput) return { code: 'otter_upload_unavailable' };
      document.documentElement?.setAttribute?.('data-otter2api-uploads-reset', '1');
      document.documentElement?.removeAttribute?.('data-otter2api-uploads');
      const dt = new DataTransfer();
      for (const item of staged) {
        dt.items.add(new File(item.chunks, item.name, { type: item.mime }));
      }
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      activeEditor = composer() ?? activeEditor;
    }

    if (isCancelled()) return { code: 'client_cancelled' };
    if (!atExpectedChat() || !idleThread() || !inWorkMode() || !activeEditor || !visible(activeEditor) || !insert(activeEditor)) {
      return { code: 'otter_interface', reason: 'composer_insert_failed' };
    }

    if (expectFiles > 0) {
      const uploadStart = Date.now();
      const uploadDeadline = Math.min(deadline, uploadStart + 180_000);
      let lastActivity = uploadStart;
      let prevSig = '';
      let sendEnabledSince = 0;
      let partialIdleSince = 0;
      let uploadOutcome = null;
      while (Date.now() < uploadDeadline) {
        if (isCancelled()) {
          uploadOutcome = { code: 'client_cancelled' };
          break;
        }
        if (!atExpectedChat() || !idleThread() || !inWorkMode()) {
          uploadOutcome = { code: 'otter_interface', reason: 'page_changed_during_upload' };
          break;
        }
        let tracked = null;
        try {
          const raw = document.documentElement?.getAttribute?.('data-otter2api-uploads');
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) tracked = parsed;
          }
        } catch {
          tracked = null;
        }
        if (tracked?.some(u => u?.status === 'error' || u?.status === 'failed' || u?.status === 'deleted')) {
          uploadOutcome = { code: 'otter_upload_failed', reason: 'upload_rejected_by_otter' };
          break;
        }
        const candidate = button(root(), 'Send message');
        const readyCount = tracked ? tracked.filter(u => u?.status === 'ready').length : 0;
        const activeCount = tracked ? tracked.filter(u => u?.status === 'uploading' || u?.status === 'processing').length : 0;
        const hasUnknown = Boolean(tracked?.some(u => u?.status === 'unknown'));
        const canSend = Boolean(enabled(candidate));
        const sig = `${tracked?.map(u => `${u.id ?? ''}:${u.status}`).join(',') ?? ''}|${canSend}`;
        const nowMs = Date.now();
        if (sig !== prevSig) {
          prevSig = sig;
          lastActivity = nowMs;
          partialIdleSince = 0;
        }
        if (canSend && readyCount === expectFiles && activeCount === 0 && !hasUnknown) {
          submit = candidate;
          break;
        }
        if (tracked && tracked.length >= expectFiles && !hasUnknown && canSend && nowMs - uploadStart >= 3_000) {
          sendEnabledSince ||= nowMs;
          if (nowMs - sendEnabledSince >= 2_000) {
            submit = candidate;
            break;
          }
        } else {
          sendEnabledSince = 0;
        }
        if (canSend && tracked && tracked.length > 0 && tracked.length < expectFiles && activeCount === 0 && !hasUnknown) {
          partialIdleSince ||= nowMs;
          if (nowMs - partialIdleSince >= 15_000) {
            uploadOutcome = { code: 'otter_upload_failed', reason: 'upload_partial_limit' };
            break;
          }
        } else {
          partialIdleSince = 0;
        }
        if (!tracked?.length && nowMs - uploadStart >= 12_000) {
          uploadOutcome = { code: 'otter_upload_failed', reason: 'upload_not_started' };
          break;
        }
        if (nowMs - lastActivity >= 90_000) {
          uploadOutcome = { code: 'otter_upload_failed', reason: 'upload_timeout' };
          break;
        }
        await delay();
      }
      if (uploadOutcome) return uploadOutcome;
      if (!submit) return { code: 'otter_upload_failed', reason: 'upload_timeout' };
    } else {
      submit = await until(() => {
        if (isCancelled()) return { cancelled: true };
        const candidate = button(root(), 'Send message');
        return enabled(candidate) && candidate;
      }, Math.min(deadline, Date.now() + 8_000));
      if (submit?.cancelled) return { code: 'client_cancelled' };
    }
    if (isCancelled()) return { code: 'client_cancelled' };
  } finally {
    if (globalThis.__otter2apiFiles) delete globalThis.__otter2apiFiles[runId];
    if (globalThis.__otter2apiCancelled) delete globalThis.__otter2apiCancelled[runId];
  }
  if (!submit || !atExpectedChat() || !idleThread() || !cleanNewThreadDom()) return { code: 'otter_interface', reason: 'send_button_unavailable' };
  if (!inWorkMode()) return { code: 'otter_work_unavailable', reason: 'work_toggle_unavailable' };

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
  // INVARIANT: nothing is awaited between click() and the `submitted: true` return below. The
  // worker relies on it: a runInOtter result can only be lost before the click (see injectRun).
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

export function stageFileChunk(runId, index, name, mime, dataB64, isFirst, isLast) {
  const store = (globalThis.__otter2apiFiles ??= Object.create(null));
  const entries = (store[runId] ??= []);
  if (isFirst || !entries[index]) {
    entries[index] = { name, mime, chunks: [], ready: false };
  }
  if (dataB64) {
    const bin = atob(dataB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    entries[index].chunks.push(bytes);
  }
  if (isLast) entries[index].ready = true;
  return true;
}

export function clearStagedFiles(runId) {
  if (globalThis.__otter2apiFiles) delete globalThis.__otter2apiFiles[runId];
}

export function cancelOtterRun(runId) {
  (globalThis.__otter2apiCancelled ??= Object.create(null))[runId] = true;
}

export function clearOtterRunCancel(runId) {
  if (globalThis.__otter2apiCancelled) delete globalThis.__otter2apiCancelled[runId];
}

export async function triggerSidebarAiChat(deadline, options = null) {
  const now = Date.now();
  const end = Math.min(deadline ?? now + 22_000, now + 22_000);
  const cleanWaitUntil = options?.waitCleanShell
    ? (end - now > 1_000 ? Math.min(end - 500, now + 15_000) : end)
    : 0;
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const clickable = 'a,button,[role="button"],[role="link"]';
  const isCleanHydrated = () => {
    if (document.querySelector?.('[data-testid="chat-local-file-input"]')) return true;
    return [...(document.querySelectorAll?.('[data-testid="otter-chat"]') ?? [])].some(el => {
      const target = (el.matches?.(clickable) ? el : el.querySelector?.(clickable)) ?? el;
      return visible(target) && /^ai\s+chat$/i.test((target.textContent || target.getAttribute?.('aria-label') || '').trim());
    });
  };
  while (Date.now() < end) {
    if (options?.waitCleanShell && Date.now() < cleanWaitUntil && !isCleanHydrated()) {
      await new Promise(resolve => setTimeout(resolve, 200));
      continue;
    }
    const byTestIdTarget = [...(document.querySelectorAll?.('[data-testid="otter-chat"]') ?? [])]
      .map(el => (el.matches?.(clickable) ? el : el.querySelector?.(clickable)) ?? el)
      .find(visible);
    if (byTestIdTarget) {
      byTestIdTarget.click();
      return { clicked: true };
    }
    const hrefTarget = [...(document.querySelectorAll?.('a[href="/otter-chat"], a[href^="/otter-chat?"]') ?? [])]
      .find(visible);
    if (hrefTarget) {
      hrefTarget.click();
      return { clicked: true };
    }
    const nav = document.querySelector('nav, aside, [role="navigation"]') ?? document.body;
    const candidates = [...(nav?.querySelectorAll(clickable) ?? [])];
    const target = candidates.find(el => visible(el) && /^(?:otter\s+)?ai\s+chat$/i.test((el.textContent || el.getAttribute('aria-label') || '').trim()));
    if (target) {
      target.click();
      return { clicked: true };
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const hasShell = Boolean(document.querySelector?.('#main-content, main, [role="main"], nav, aside, [role="navigation"]'));
  return { clicked: false, reason: hasShell ? 'sidebar_not_found' : 'page_not_loaded' };
}

export async function triggerNewChatButton(deadline) {
  const end = Math.min(deadline ?? Date.now() + 5_000, Date.now() + 5_000);
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const hasBlockingPopup = el => {
    const value = el.getAttribute?.('aria-haspopup');
    return value !== null && value !== undefined && value !== 'false';
  };
  const isEnabled = el => !el.disabled && el.getAttribute?.('aria-disabled') !== 'true';
  const labelMatches = el => {
    const ariaOrTitle = (el.getAttribute?.('aria-label') || el.getAttribute?.('title') || '').trim();
    if (ariaOrTitle) return /^new(?:\s+chat)?$/i.test(ariaOrTitle);
    return /^new(?:\s+chat)?$/i.test((el.textContent || '').trim());
  };
  const isNewButton = el => visible(el) &&
    isEnabled(el) &&
    el.getAttribute?.('data-testid') !== 'session-history' &&
    !hasBlockingPopup(el) &&
    labelMatches(el);
  while (Date.now() < end) {
    if (location.pathname === '/otter-chat' && !new URL(location.href).searchParams.has('threadUUID')) return { alreadyNew: true };
    const scope = document.querySelector?.('#main-content, main, [role="main"]') ?? document;
    const candidates = [...(scope.querySelectorAll?.('button,a,[role="button"]') ?? [])];
    const btn = candidates.find(el => isNewButton(el) && (el.getAttribute?.('aria-label') || el.getAttribute?.('title')))
      ?? candidates.find(isNewButton);
    if (btn) {
      btn.click();
      return { clicked: true };
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { clicked: false };
}
