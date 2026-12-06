import { JOB_TIMEOUT_MS, MAX_CONCURRENT_JOBS, UPLOAD_CHUNK_BYTES, threadUrl, validUuid } from './chat-contract.js';
import { monitorResponse } from './browser-run.js';
import {
  cancelOtterRun, clearStagedFiles, readOtterRun, runInOtter, stageFileChunk, triggerNewChatButton, triggerSidebarAiChat,
} from './otter.js';
import * as pairing from './pairing.js';

const HOME = 'https://otter.ai/home';
const CHAT = 'https://otter.ai/otter-chat';
const activeReads = new Map();
const activeJobs = new Map();
const pendingChunks = new Map();
let submitChain = Promise.resolve();
let connection;
let retry;
let lastWorkThread = null;

function withSubmitGate(job, fn) {
  const previous = submitChain;
  let release;
  submitChain = new Promise(resolve => { release = resolve; });
  return previous.then(async () => {
    if (job.cancelled) {
      release();
      return null;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

async function sha256Hex(value) {
  if (typeof value !== 'string' || !globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function resolveHistoryResult(messages, requestedThread, queryMessageUuid, promptSha256) {
  if (messages.length === 0) return { ok: false, code: 'otter_thread_empty' };
  const sorted = [...messages].sort((a, b) => (Number(a?.created_at) || 0) - (Number(b?.created_at) || 0));
  const queries = sorted.filter(m => m?.type === 'bot_query' || m?.type === 'service_query');
  const responses = sorted.filter(m => m?.type === 'bot_response');

  if (queryMessageUuid || promptSha256) {
    let targetQuery = queryMessageUuid
      ? queries.findLast(q => q?.uuid?.toLowerCase() === queryMessageUuid.toLowerCase())
      : null;
    if (!targetQuery && promptSha256) {
      for (let i = queries.length - 1; i >= 0; i--) {
        const raw = queries[i]?.text ?? '';
        if (await sha256Hex(raw) === promptSha256 || await sha256Hex(raw.trim()) === promptSha256) {
          targetQuery = queries[i];
          break;
        }
      }
    }
    const targetUuid = targetQuery?.uuid ?? queryMessageUuid;
    const match = targetUuid
      ? responses.findLast(r => (r?.query_message_uuid ?? r?.chat_message_uuid)?.toLowerCase() === targetUuid.toLowerCase())
      : null;
    if (!targetQuery && !match) return { ok: false, code: 'otter_not_submitted' };
    if (!match) return { ok: false, code: 'otter_thread_pending' };
    if (match.step_blocks?.some(block => block?.type === 'pending_interaction')) return { ok: false, code: 'otter_blocked' };
    if (!match.finished) return { ok: false, code: 'otter_thread_generating' };
    if (match.is_error) return { ok: false, code: 'otter_remote_error' };
    const answer = match.text?.trim();
    if (!answer) return { ok: false, code: 'otter_thread_pending' };
    return {
      ok: true,
      text: answer,
      thread_url: requestedThread,
      matched_turn: true,
      ...(validUuid(targetUuid) ? { query_message_uuid: targetUuid.toLowerCase() } : {}),
    };
  }

  const lastQuery = queries.at(-1);
  const lastResponse = responses.at(-1);
  const paired = !lastQuery || !lastResponse
    ? lastResponse
    : ((lastResponse.query_message_uuid ?? lastResponse.chat_message_uuid) === lastQuery.uuid ||
        (lastResponse.created_at ?? 0) >= (lastQuery.created_at ?? 0))
      ? lastResponse
      : null;
  if (paired?.step_blocks?.some(block => block?.type === 'pending_interaction')) return { ok: false, code: 'otter_blocked' };
  if (paired && !paired.finished) return { ok: false, code: 'otter_thread_generating' };
  if (lastQuery && !paired) return { ok: false, code: 'otter_thread_pending' };
  if (paired?.is_error) return { ok: false, code: 'otter_remote_error' };
  const answer = paired?.finished && paired.text?.trim();
  if (!answer) return { ok: false, code: 'otter_thread_pending' };
  return { ok: true, text: answer, thread_url: requestedThread };
}

function badge(connected) {
  chrome.action.setBadgeText({ text: connected ? 'ON' : 'OFF' }).catch(() => {});
  chrome.action.setTitle({ title: connected ? 'Otter2API · gateway connected' : 'Otter2API · gateway offline' }).catch(() => {});
}

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}

async function removeTab(tabId) {
  if (tabId !== undefined) await chrome.tabs.remove(tabId).catch(() => {});
}

function cancel(job) {
  job.cancelled = true;
  activeJobs.delete(job.id);
  for (const [reqId, pending] of pendingChunks.entries()) {
    if (pending.jobId === job.id) {
      pendingChunks.delete(reqId);
      pending.reject(new Error('cancelled'));
    }
  }
  if (job.tabId !== undefined && !job.readOnly && !job.submitted) {
    chrome.scripting?.executeScript?.({ target: { tabId: job.tabId }, func: cancelOtterRun, args: [job.id] })?.catch?.(() => {});
  }
  job.stopWaiting?.();
}

function requestFileChunk(socket, job, fileId, offset) {
  const p = new Promise((resolve, reject) => {
    if (job.cancelled || socket.readyState !== WebSocket.OPEN) {
      reject(new Error('offline'));
      return;
    }
    const reqId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingChunks.delete(reqId);
      reject(new Error('chunk_timeout'));
    }, 15_000);
    pendingChunks.set(reqId, {
      jobId: job.id,
      resolve: data => { clearTimeout(timer); resolve(data); },
      reject: err => { clearTimeout(timer); reject(err); },
    });
    send(socket, { type: 'file_chunk_req', req_id: reqId, id: job.id, file_id: fileId, offset });
  });
  p.catch(() => {});
  return p;
}

function announceThread(job, url) {
  if (job.cancelled || job.thread) return;
  const thread = threadUrl(url);
  if (!thread) return;
  job.thread = thread;
  if (!job.readOnly) lastWorkThread = thread;
  send(job.socket, { type: 'thread', id: job.id, thread_url: thread });
}

chrome.tabs.onUpdated.addListener((tabId, { url }) => {
  for (const job of activeJobs.values()) {
    if (job.submitted && job.tabId === tabId) announceThread(job, url);
  }
});

async function otterLoaded(job) {
  const readyBy = Math.min(job.deadline, Date.now() + 28_000);
  while (!job.cancelled && Date.now() < readyBy) {
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab.pendingUrl) {
      const url = tab.url?.startsWith('https://otter.ai/') ? new URL(tab.url) : null;
      if (url && /(?:login|sign.?in|auth)/i.test(url.pathname)) return 'otter_login';
      const newChat = url?.pathname === '/otter-chat' && !url.searchParams.has('threadUUID');
      const matchesChat = job.requestedThread ? threadUrl(tab.url) === job.requestedThread : newChat;
      // The chat DOM can be ready while unrelated resources keep the tab loading.
      if (matchesChat) return null;
      if (tab.status === 'complete') {
        if (!url) return 'otter_login';
        if (job.requestedThread && newChat) return 'otter_thread_empty';
        return job.requestedThread ? 'otter_thread_unavailable' : 'otter_interface';
      }
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return 'otter_unavailable';
}

async function waitTabPath(job, predicate, timeoutMs = 15_000) {
  const until = Math.min(job.deadline, Date.now() + timeoutMs);
  while (!job.cancelled && Date.now() < until) {
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab.pendingUrl && tab.url?.startsWith('https://otter.ai/')) {
      const url = new URL(tab.url);
      if (predicate(tab, url)) return tab;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return null;
}

async function discoverWorkThread(preferredSeed) {
  const seed = lastWorkThread ?? threadUrl(preferredSeed);
  if (seed) return seed;
  if (typeof fetch !== 'function') return null;
  try {
    const signal = globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(5_000) : undefined;
    const res = await fetch('https://otter.ai/forward/api/v1/chat_sessions?limit=100', {
      credentials: 'include',
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    const match = sessions.find(s => s?.scope === 'work_session' && validUuid(s?.thread_uuid));
    if (!match) return null;
    const found = `https://otter.ai/otter-chat?threadUUID=${match.thread_uuid.toLowerCase()}`;
    lastWorkThread = found;
    return found;
  } catch {
    return null;
  }
}

async function recoverClassicShell(job, inject, seedUrl = HOME) {
  await chrome.tabs.update(job.tabId, { url: seedUrl, ...(pairing.activateTabs === true ? { active: true } : {}) });
  const isHome = seedUrl === HOME;
  const ready = await waitTabPath(
    job,
    (tab, url) => (isHome ? url.pathname === '/home' : threadUrl(tab.url) === seedUrl),
    15_000,
  );
  if (job.cancelled || !ready) return false;
  const clickRes = await inject(triggerSidebarAiChat, [job.deadline, isHome ? null : { waitCleanShell: true }]);
  if (job.cancelled || !clickRes?.clicked) return false;
  let chatTab = await waitTabPath(
    job,
    (_, url) => url.pathname === '/otter-chat' && (isHome || !url.searchParams.has('threadUUID')),
    isHome ? 15_000 : 8_000,
  );
  if (!isHome && !chatTab && !job.cancelled) {
    const onChat = await waitTabPath(job, (_, url) => url.pathname === '/otter-chat', 1_000);
    if (onChat) {
      await inject(triggerNewChatButton, [job.deadline]);
      if (job.cancelled) return false;
      chatTab = await waitTabPath(job, (_, url) => url.pathname === '/otter-chat' && !url.searchParams.has('threadUUID'), 6_000);
    }
    if (!chatTab) return false;
  }
  if (job.cancelled || !chatTab) return false;
  if (isHome && new URL(chatTab.url).searchParams.has('threadUUID')) {
    await inject(triggerNewChatButton, [job.deadline]);
    if (job.cancelled) return false;
    chatTab = await waitTabPath(job, (_, url) => url.pathname === '/otter-chat' && !url.searchParams.has('threadUUID'), 6_000);
    if (!chatTab) return false;
  }
  const err = await otterLoaded(job);
  return !err;
}

async function execute(socket, message) {
  const {
    id, prompt, timeout_ms, thread_url, seed_thread_url: seedThreadUrl,
    query_message_uuid: queryMessageUuid, prompt_sha256: promptSha256, files,
  } = message;
  const readOnly = message.type === 'fetch_thread';
  const attachedFiles = !readOnly && Array.isArray(files) ? files : [];
  if (activeJobs.size >= MAX_CONCURRENT_JOBS || activeJobs.has(id)) {
    send(socket, { type: 'error', id, code: 'browser_busy' });
    return;
  }
  if (typeof id !== 'string' || (!readOnly && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 18_000)) ||
      !Number.isInteger(timeout_ms) || timeout_ms < 1) return;
  if (timeout_ms > JOB_TIMEOUT_MS) {
    send(socket, { type: 'error', id, code: 'browser_upgrade_required' });
    return;
  }
  if (!readOnly && message.mode !== 'work') {
    send(socket, { type: 'error', id, code: 'browser_upgrade_required' });
    return;
  }

  const requestedThread = threadUrl(thread_url);
  if ((readOnly || thread_url !== undefined) && (!requestedThread || requestedThread !== thread_url)) {
    send(socket, { type: 'error', id, code: 'otter_thread_unavailable' });
    return;
  }
  const validSeed = threadUrl(seedThreadUrl);
  if (!readOnly && validSeed && !lastWorkThread) lastWorkThread = validSeed;
  const job = { id, socket, requestedThread, readOnly, deadline: Date.now() + timeout_ms, cancelled: false };
  activeJobs.set(id, job);
  let reply;
  let sentSubmitted = false;
  let sentQueryUuid = null;
  const report = phase => {
    if (!readOnly && !job.cancelled) send(socket, { type: 'progress', id, phase });
  };
  const notifySubmitted = uuid => {
    const clean = validUuid(uuid) ? uuid.toLowerCase() : null;
    if (!readOnly && !job.cancelled && (!sentSubmitted || (clean && !sentQueryUuid))) {
      sentSubmitted = true;
      if (clean) sentQueryUuid = clean;
      send(socket, { type: 'submitted', id, ...(clean ? { query_message_uuid: clean } : {}) });
    }
  };
  const stopped = new Promise(resolve => { job.stopWaiting = resolve; });
  const inject = async (func, args) => {
    const frames = await Promise.race([chrome.scripting.executeScript({
      target: { tabId: job.tabId }, injectImmediately: true, func, args,
    }), stopped]);
    return frames?.[0]?.result;
  };
  try {
    report('opening_chat');
    const runReadOnly = async () => {
      const tab = await chrome.tabs.create({ url: requestedThread ?? CHAT, active: pairing.activateTabs === true });
      job.tabId = tab.id;
      if (job.cancelled) return { cancelled: true };
      const error = await Promise.race([otterLoaded(job), stopped.then(() => 'cancelled')]);
      if (job.cancelled || error === 'cancelled') return { cancelled: true };
      if (error) return { error };
      job.thread = requestedThread ?? undefined;
      report('preparing_message');
      const runOptions = queryMessageUuid || promptSha256
        ? { ...(queryMessageUuid ? { queryMessageUuid } : {}), ...(promptSha256 ? { promptSha256 } : {}) }
        : null;
      return { result: await inject(runInOtter, [null, job.deadline, requestedThread, id, runOptions]) };
    };

    const runPromptJob = async () => {
      let recoveredClassic = false;
      const runOptions = attachedFiles.length > 0 ? { prepareOnly: true } : null;
      const prepStage = await Promise.race([withSubmitGate(job, async () => {
        const tab = await chrome.tabs.create({ url: requestedThread ?? CHAT, active: pairing.activateTabs === true });
        job.tabId = tab.id;
        if (job.cancelled) return { cancelled: true };
        const error = await Promise.race([otterLoaded(job), stopped.then(() => 'cancelled')]);
        if (job.cancelled || error === 'cancelled') return { cancelled: true };
        if (error) return { error };
        job.thread = requestedThread ?? undefined;
        if (pairing.activateTabs === true) {
          await chrome.tabs.update?.(job.tabId, { active: true })?.catch?.(() => {});
        }
        report('preparing_message');
        let res = await inject(runInOtter, [prompt, job.deadline, requestedThread, id, runOptions]);
        if (res?.code === 'otter_classic_shell' && !requestedThread && !recoveredClassic && !job.cancelled) {
          recoveredClassic = true;
          const workSeed = await discoverWorkThread(seedThreadUrl);
          if (job.cancelled) return { cancelled: true };
          if (workSeed) {
            if (await recoverClassicShell(job, inject, workSeed)) {
              if (job.cancelled) return { cancelled: true };
              res = await inject(runInOtter, [prompt, job.deadline, requestedThread, id, runOptions]);
            } else if (workSeed === lastWorkThread) {
              lastWorkThread = null;
            }
          }
          if (res?.code === 'otter_classic_shell' && !job.cancelled) {
            if (await recoverClassicShell(job, inject, HOME)) {
              if (job.cancelled) return { cancelled: true };
              res = await inject(runInOtter, [prompt, job.deadline, requestedThread, id, runOptions]);
            } else if (!job.cancelled) {
              return { error: 'otter_work_unavailable' };
            }
          }
          if (job.cancelled) return { cancelled: true };
          if (res?.code === 'otter_classic_shell') return { error: 'otter_work_unavailable' };
        }
        return { result: res };
      }), stopped.then(() => ({ cancelled: true }))]);

      if (job.cancelled || prepStage?.cancelled || prepStage?.error) return prepStage;
      if (attachedFiles.length === 0 || !prepStage?.result?.ready) return prepStage;

      // Stream files over WS outside submitGate so parallel slots never wait on disk/IO
      report('uploading_files');
      for (let i = 0; i < attachedFiles.length; i++) {
        const file = attachedFiles[i];
        let offset = 0;
        let isFirst = true;
        let lastHeartbeat = Date.now();
        while (!job.cancelled) {
          const chunk = await Promise.race([
            requestFileChunk(socket, job, file.id, offset),
            stopped.then(() => null),
          ]);
          if (job.cancelled || !chunk) return { cancelled: true };
          if (chunk.error) return { error: 'otter_upload_failed' };
          const stepBytes = Number.isInteger(chunk.bytes)
            ? chunk.bytes
            : Math.min(UPLOAD_CHUNK_BYTES, Math.max(0, file.size - offset));
          if (stepBytes <= 0 && !chunk.eof) return { error: 'otter_upload_failed' };
          offset += stepBytes;
          const isLast = Boolean(chunk.eof) || offset >= file.size;
          await inject(stageFileChunk, [id, i, file.name, file.mime, chunk.data_b64, isFirst, isLast]);
          isFirst = false;
          if (Date.now() - lastHeartbeat >= 4_000) {
            lastHeartbeat = Date.now();
            report('uploading_files');
          }
          if (isLast) break;
        }
      }
      if (job.cancelled) return { cancelled: true };

      return Promise.race([withSubmitGate(job, async () => {
        if (pairing.activateTabs === true) {
          await chrome.tabs.update?.(job.tabId, { active: true })?.catch?.(() => {});
        }
        report('uploading_files');
        const submitResult = await inject(runInOtter, [prompt, job.deadline, requestedThread, id, { expectFiles: attachedFiles.length }]);
        return { result: submitResult };
      }), stopped.then(() => ({ cancelled: true }))]);
    };

    const stage = readOnly ? await runReadOnly() : await runPromptJob();
    if (job.cancelled || stage?.cancelled) return;
    if (stage?.error) {
      reply = { type: 'error', id, code: stage.error };
    } else {
      let result = stage?.result;
      if (result?.submitted && !job.cancelled) {
        job.submitted = true;
        notifySubmitted(result.query_message_uuid);
        result = await monitorResponse({
          deadline: job.deadline - 3_000,
          read: async () => {
            const snapshot = await inject(readOtterRun, [id]);
            announceThread(job, snapshot?.thread_url);
            if (snapshot?.query_message_uuid) notifySubmitted(snapshot.query_message_uuid);
            return snapshot;
          },
          report,
          cancelled: () => job.cancelled,
        });
      }
      if (job.cancelled) return;
      const code = result?.code === 'otter_classic_shell' ? 'otter_work_unavailable' : result?.code;
      if (!readOnly && result?.text) {
        const solvedThread = threadUrl(result.thread_url);
        if (solvedThread) lastWorkThread = solvedThread;
      }
      reply = result?.text
        ? {
            type: 'result',
            id,
            text: result.text,
            thread_url: result.thread_url,
            ...(result.matched_turn ? { matched_turn: true } : {}),
            ...(validUuid(result.query_message_uuid) ? { query_message_uuid: result.query_message_uuid.toLowerCase() } : {}),
          }
        : { type: 'error', id, code: code ?? 'otter_answer' };
    }
  } catch {
    reply = { type: 'error', id, code: 'otter_interface' };
  } finally {
    activeJobs.delete(id);
    if (attachedFiles.length > 0 && job.tabId !== undefined) {
      await chrome.scripting.executeScript({ target: { tabId: job.tabId }, func: clearStagedFiles, args: [id] }).catch(() => {});
    }
    const closeFailure = [
      'otter_thread_unavailable',
      'otter_thread_empty',
      'otter_work_unavailable',
      'otter_classic_shell',
      'otter_upload_unavailable',
      'otter_upload_failed',
      'otter_thread_busy',
      'otter_unavailable',
      'otter_remote_error',
    ].includes(reply?.code);
    if (pairing.activateTabs === true || readOnly || !job.thread || closeFailure || (!job.cancelled && reply?.type === 'result')) {
      await removeTab(job.tabId);
    }
    if (activeJobs.size === 0 && connection !== socket) connect();
  }
  if (!job.cancelled) send(socket, reply);
}

async function handleFetchThread(socket, message) {
  const { id, timeout_ms, thread_url, query_message_uuid: queryMessageUuid, prompt_sha256: promptSha256 } = message;
  if (typeof id !== 'string' || !Number.isInteger(timeout_ms) || timeout_ms < 1) return;
  if (timeout_ms > JOB_TIMEOUT_MS) {
    send(socket, { type: 'error', id, code: 'browser_upgrade_required' });
    return;
  }
  const requestedThread = threadUrl(thread_url);
  if (!requestedThread || requestedThread !== thread_url) {
    send(socket, { type: 'error', id, code: 'otter_thread_unavailable' });
    return;
  }
  if (typeof fetch !== 'function') {
    await execute(socket, message);
    return;
  }

  const threadUuid = new URL(requestedThread).searchParams.get('threadUUID');
  const controller = new AbortController();
  const timeoutSignal = globalThis.AbortSignal?.timeout ? globalThis.AbortSignal.timeout(timeout_ms) : null;
  const signal = timeoutSignal && globalThis.AbortSignal?.any
    ? AbortSignal.any([controller.signal, timeoutSignal])
    : (timeoutSignal ?? controller.signal);
  activeReads.set(id, controller);
  let fallback = false;
  try {
    const url = `https://otter.ai/forward/api/v1/list_chat_message_history?thread_scope=user_session&page_size=50&thread_uuid=${encodeURIComponent(threadUuid)}`;
    const res = await fetch(url, { credentials: 'include', signal });
    if (controller.signal.aborted) return;
    if (res.status === 401) {
      send(socket, { type: 'error', id, code: 'otter_login' });
      return;
    }
    if (res.status === 404) {
      send(socket, { type: 'error', id, code: 'otter_thread_empty' });
      return;
    }
    if (!res.ok) {
      fallback = true;
    } else {
      const data = await res.json().catch(() => null);
      const messages = data?.messages_history?.messages;
      if (!Array.isArray(messages)) {
        fallback = true;
      } else {
        const outcome = await resolveHistoryResult(messages, requestedThread, queryMessageUuid, promptSha256);
        if (controller.signal.aborted) return;
        send(socket, outcome.ok
          ? {
              type: 'result',
              id,
              text: outcome.text,
              thread_url: outcome.thread_url,
              ...(outcome.matched_turn ? { matched_turn: true } : {}),
              ...(outcome.query_message_uuid ? { query_message_uuid: outcome.query_message_uuid } : {}),
            }
          : { type: 'error', id, code: outcome.code });
        return;
      }
    }
  } catch {
    if (controller.signal.aborted) return;
    fallback = true;
  } finally {
    activeReads.delete(id);
  }

  if (fallback) {
    if (activeJobs.size === 0) {
      await execute(socket, message);
    } else {
      send(socket, { type: 'error', id, code: 'otter_thread_unavailable' });
    }
  }
}

function connect() {
  if (activeJobs.size > 0 || (connection && connection.readyState <= WebSocket.OPEN)) return;
  clearTimeout(retry);
  const socket = new WebSocket(pairing.endpoint);
  connection = socket;
  let paired = false;
  let heartbeat;
  let lastResponse = Date.now();

  socket.onopen = () => {
    send(socket, {
      type: 'hello',
      token: pairing.token,
      max_timeout_ms: JOB_TIMEOUT_MS,
      max_concurrency: MAX_CONCURRENT_JOBS,
      supports_threads: true,
      supports_progress: true,
      supports_work: true,
      supports_concurrent_reads: true,
      supports_files: true,
    });
    heartbeat = setInterval(() => {
      if (Date.now() - lastResponse > 35_000) socket.close();
      else send(socket, { type: 'ping' });
    }, 10_000);
  };
  socket.onmessage = ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { socket.close(); return; }
    lastResponse = Date.now();
    if (message?.type === 'ready') {
      paired = true;
      badge(true);
    }
    if (paired && message?.type === 'file_chunk_res' && typeof message.req_id === 'string') {
      const pending = pendingChunks.get(message.req_id);
      if (pending) {
        pendingChunks.delete(message.req_id);
        pending.resolve(message);
      }
      return;
    }
    if (paired && message?.type === 'run') void execute(socket, message);
    if (paired && message?.type === 'fetch_thread') void handleFetchThread(socket, message);
    if (paired && message?.type === 'cancel') {
      const target = activeJobs.get(message.id);
      if (target) cancel(target);
      activeReads.get(message.id)?.abort();
    }
  };
  socket.onerror = () => socket.close();
  socket.onclose = () => {
    clearInterval(heartbeat);
    if (connection !== socket) return;
    for (const job of activeJobs.values()) cancel(job);
    for (const pending of pendingChunks.values()) pending.reject(new Error('offline'));
    pendingChunks.clear();
    for (const controller of activeReads.values()) controller.abort();
    activeReads.clear();
    connection = undefined;
    badge(false);
    retry = setTimeout(connect, 2_000);
  };
}

function start() {
  void chrome.alarms.create('gateway', { periodInMinutes: 0.5 });
  connect();
}

chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'gateway') connect(); });
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
chrome.action.onClicked.addListener(connect);
start();
