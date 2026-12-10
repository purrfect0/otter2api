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
const BAD_SEED_TTL_MS = 30 * 60_000;
const RECOVERY_BUDGET_MS = 90_000;
const badSeeds = new Map();
let connection;
let retry;
let lastWorkThread = null;
let directChatClassic = false;

function isBadSeed(seed) {
  if (!seed) return false;
  const expires = badSeeds.get(seed);
  if (!expires) return false;
  if (expires <= Date.now()) {
    badSeeds.delete(seed);
    return false;
  }
  return true;
}

function markBadSeed(seed) {
  if (!seed) return;
  badSeeds.set(seed, Date.now() + BAD_SEED_TTL_MS);
  if (lastWorkThread === seed) lastWorkThread = null;
}

const ALLOWED_REASONS = new Set([
  'chrome_error_page',
  'proxy_or_network_error',
  'host_access_denied',
  'tab_closed',
  'frame_removed',
  'script_injection_failed',
  'unexpected_chat_url',
  'composer_not_found',
  'dirty_new_chat_dom',
  'composer_insert_failed',
  'page_changed_during_upload',
  'send_button_unavailable',
  'page_not_loaded',
  'seed_tab_timeout',
  'recovery_budget_exhausted',
  'sidebar_not_found',
  'new_chat_nav_failed',
  'classic_shell_persisted',
  'work_toggle_unavailable',
  'upload_staging_incomplete',
  'upload_rejected_by_otter',
  'upload_not_started',
  'upload_partial_limit',
  'upload_timeout',
  'thread_not_rendered',
]);
const RECOVERY_REASONS = new Set([
  'page_not_loaded',
  'seed_tab_timeout',
  'recovery_budget_exhausted',
  'sidebar_not_found',
  'new_chat_nav_failed',
  'classic_shell_persisted',
  'work_toggle_unavailable',
]);
const OTTER_LOGIN_PATH = /^\/(?:login|signin|sign-in|signup|logout)(?:\/|$)/i;
const NET_ERROR_RE = /\bnet::ERR_[A-Z0-9_]+\b|\bERR_(?:PROXY_[A-Z0-9_]+|TUNNEL_CONNECTION_FAILED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_[A-Z0-9_]+|ADDRESS_UNREACHABLE|TIMED_OUT)\b/;
// executeScript errors raised before the injected function could run at all.
const SCRIPT_NEVER_RAN_RE = /Cannot access contents of url|Cannot access a chrome|showing error page|chrome-error:\/\/|No tab with id|net::ERR_/i;
const sanitizeReason = reason => (typeof reason === 'string' && ALLOWED_REASONS.has(reason) ? reason : null);

// Only an explicit verdict from runInOtter counts. A missing result (the page navigated or the
// script result was lost) may come after Send was clicked, so it must never trigger a re-run.
function isPreSubmitFailure(res) {
  return Boolean(res) && !res.submitted && !res.ready &&
    ['otter_classic_shell', 'otter_interface', 'otter_work_unavailable'].includes(res.code);
}

function classifyBrowserError(error) {
  const msg = String(error?.message || error || '');
  if (/chrome-error:\/\/|showing error page/i.test(msg)) {
    return { code: 'otter_network_error', reason: 'chrome_error_page' };
  }
  const urlMatch = /Cannot access contents of url\s+"([^"]+)"/i.exec(msg);
  if (/Cannot access contents of url/i.test(msg)) {
    let parsed = null;
    if (urlMatch) {
      try { parsed = new URL(urlMatch[1]); } catch {}
    }
    const loginHost = Boolean(parsed && /^(?:accounts\.google\.com|login\.microsoftonline\.com|[\w-]+\.okta\.com|[\w-]+\.auth0\.com)$/i.test(parsed.hostname));
    const loginPath = Boolean(parsed && /^\/(?:login|signin|sign-in|auth|oauth|sso)(?:\/|$)/i.test(parsed.pathname));
    if (loginHost || loginPath || (!parsed && /(?:login|sign.?in|accounts\.google|okta)/i.test(msg))) {
      return { code: 'otter_login' };
    }
    return { code: 'otter_unavailable', reason: 'host_access_denied' };
  }
  if (NET_ERROR_RE.test(msg) || (error?.name === 'TypeError' && /failed to fetch|networkerror/i.test(msg))) {
    return { code: 'otter_network_error', reason: 'proxy_or_network_error' };
  }
  if (/No tab with id|Tab was closed|No current window/i.test(msg)) {
    return { code: 'otter_unavailable', reason: 'tab_closed' };
  }
  if (/Frame\b.*\bwas removed/i.test(msg)) {
    return { code: 'otter_unavailable', reason: 'frame_removed' };
  }
  return { code: 'otter_interface', reason: 'script_injection_failed' };
}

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
    chrome.scripting?.executeScript?.({ target: { tabId: job.tabId }, injectImmediately: true, func: cancelOtterRun, args: [job.id] })?.catch?.(() => {});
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
      if (tab.status === 'complete' && tab.url?.startsWith('chrome-error://')) return 'otter_network_error';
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

function isLoginRedirectUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) return false;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.hostname === 'otter.ai' || parsed.hostname === 'www.otter.ai') {
    return OTTER_LOGIN_PATH.test(parsed.pathname);
  }
  return /^(?:accounts\.google\.com|login\.microsoftonline\.com|[\w-]+\.okta\.com|[\w-]+\.auth0\.com)$/i.test(parsed.hostname) ||
    /^\/(?:login|signin|sign-in|auth|oauth|sso)(?:\/|$)/i.test(parsed.pathname);
}

async function waitTabPath(job, predicate, timeoutMs = 15_000) {
  const until = Math.min(job.deadline, Date.now() + timeoutMs);
  while (!job.cancelled && Date.now() < until) {
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab.pendingUrl) {
      if (tab.status === 'complete' && tab.url?.startsWith('chrome-error://')) {
        return { networkError: true };
      }
      if (tab.status === 'complete' && isLoginRedirectUrl(tab.url)) {
        return { loginError: true };
      }
      if (tab.url?.startsWith('https://otter.ai/')) {
        const url = new URL(tab.url);
        if (predicate(tab, url)) return tab;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return null;
}

async function discoverWorkThread(preferredSeed) {
  const cleanLast = lastWorkThread && !isBadSeed(lastWorkThread) ? lastWorkThread : null;
  const cleanPreferred = threadUrl(preferredSeed);
  const seed = cleanLast ?? (cleanPreferred && !isBadSeed(cleanPreferred) ? cleanPreferred : null);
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
    const toThread = s => (validUuid(s?.thread_uuid) ? `https://otter.ai/otter-chat?threadUUID=${s.thread_uuid.toLowerCase()}` : null);
    const candidates = [
      ...sessions.filter(s => s?.scope === 'work_session'),
      ...sessions.filter(s => s?.scope !== 'work_session'),
    ];
    for (const s of candidates) {
      const found = toThread(s);
      if (found && !isBadSeed(found)) return found;
    }
    return null;
  } catch {
    return null;
  }
}

async function replaceJobTab(job, url) {
  const prevTabId = job.tabId;
  const tab = await chrome.tabs.create({ url, active: pairing.activateTabs === true });
  if (job.cancelled) {
    await removeTab(tab?.id);
    return false;
  }
  job.tabId = tab.id;
  if (prevTabId !== undefined && prevTabId !== tab.id) {
    await removeTab(prevTabId);
  }
  return true;
}

async function recoverClassicShell(job, inject, seedUrl = HOME, recoveryDeadline = job.deadline) {
  const boundedDeadline = Math.min(job.deadline, recoveryDeadline);
  if (boundedDeadline <= Date.now()) return { ok: false, reason: 'recovery_budget_exhausted', transient: true };
  if (!(await replaceJobTab(job, seedUrl))) return { ok: false };
  const boundedJob = boundedDeadline < job.deadline
    ? {
        get cancelled() { return job.cancelled; },
        get tabId() { return job.tabId; },
        get requestedThread() { return job.requestedThread; },
        deadline: boundedDeadline,
      }
    : job;
  const isHome = seedUrl === HOME;
  const ready = await waitTabPath(
    boundedJob,
    (tab, url) => (isHome ? url.pathname === '/home' : threadUrl(tab.url) === seedUrl),
    15_000,
  );
  if (ready?.networkError) return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
  if (ready?.loginError) return { ok: false, error: 'otter_login' };
  if (job.cancelled) return { ok: false };
  if (!ready) return { ok: false, reason: 'seed_tab_timeout', transient: true };
  const clickRes = await inject(triggerSidebarAiChat, [boundedDeadline, isHome ? null : { waitCleanShell: true }]);
  if (job.cancelled) return { ok: false };
  if (!clickRes?.clicked) {
    const pageNotLoaded = clickRes?.reason === 'page_not_loaded';
    return {
      ok: false,
      reason: pageNotLoaded ? 'page_not_loaded' : 'sidebar_not_found',
      transient: pageNotLoaded,
    };
  }
  let chatTab = await waitTabPath(
    boundedJob,
    (_, url) => url.pathname === '/otter-chat' && (isHome || !url.searchParams.has('threadUUID')),
    isHome ? 15_000 : 5_500,
  );
  if (chatTab?.networkError) return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
  if (chatTab?.loginError) return { ok: false, error: 'otter_login' };
  if (!isHome && !chatTab && !job.cancelled) {
    const onChat = await waitTabPath(boundedJob, (_, url) => url.pathname === '/otter-chat', 1_000);
    if (onChat?.networkError) return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
    if (onChat?.loginError) return { ok: false, error: 'otter_login' };
    if (onChat) {
      await inject(triggerNewChatButton, [boundedDeadline]);
      if (job.cancelled) return { ok: false };
      chatTab = await waitTabPath(boundedJob, (_, url) => url.pathname === '/otter-chat' && !url.searchParams.has('threadUUID'), 6_000);
      if (chatTab?.networkError) return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
      if (chatTab?.loginError) return { ok: false, error: 'otter_login' };
    }
    if (!chatTab) return { ok: false, reason: 'new_chat_nav_failed' };
  }
  if (job.cancelled) return { ok: false };
  if (!chatTab) return { ok: false, reason: 'new_chat_nav_failed' };
  if (isHome && new URL(chatTab.url).searchParams.has('threadUUID')) {
    await inject(triggerNewChatButton, [boundedDeadline]);
    if (job.cancelled) return { ok: false };
    chatTab = await waitTabPath(boundedJob, (_, url) => url.pathname === '/otter-chat' && !url.searchParams.has('threadUUID'), 6_000);
    if (chatTab?.networkError) return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
    if (chatTab?.loginError) return { ok: false, error: 'otter_login' };
    if (!chatTab) return { ok: false, reason: 'new_chat_nav_failed' };
  }
  const err = await otterLoaded(boundedJob);
  if (err === 'otter_network_error') return { ok: false, error: 'otter_network_error', reason: 'chrome_error_page' };
  if (err === 'otter_login') return { ok: false, error: 'otter_login' };
  if (err === 'otter_unavailable') return { ok: false, reason: 'page_not_loaded', transient: true };
  if (err) return { ok: false, reason: 'new_chat_nav_failed' };
  return { ok: true };
}

async function execute(socket, message) {
  const {
    id, prompt, timeout_ms, thread_url, seed_thread_url: seedThreadUrl,
    query_message_uuid: queryMessageUuid, prompt_sha256: promptSha256, files,
  } = message;
  const readOnly = message.type === 'fetch_thread';
  const attachedFiles = !readOnly && Array.isArray(files) ? files : [];
  if (activeJobs.size >= MAX_CONCURRENT_JOBS || activeJobs.has(id)) {
    send(socket, { type: 'error', id, code: 'browser_busy', sent: false });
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
  if (!readOnly && validSeed && !lastWorkThread && !isBadSeed(validSeed)) lastWorkThread = validSeed;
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
  // Set while a runInOtter call that may click Send has no explicit verdict (its result was lost
  // or the injection failed mid-run). Such a job is never reported as unsent and never re-run.
  let clickUnproven = false;
  const injectRun = async args => {
    if (args[4]?.prepareOnly) return inject(runInOtter, args);
    clickUnproven = true;
    let res;
    try {
      res = await inject(runInOtter, args);
    } catch (error) {
      // Chrome refused to inject at all (error page, login redirect, missing tab): nothing was clicked.
      if (SCRIPT_NEVER_RAN_RE.test(String(error?.message ?? error))) clickUnproven = false;
      throw error;
    }
    if (typeof res?.code === 'string' && !res.submitted && !res.ready) clickUnproven = false;
    return res;
  };
  try {
    report('opening_chat');
    const runReadOnly = async () => {
      const tab = await chrome.tabs.create({ url: requestedThread ?? CHAT, active: pairing.activateTabs === true });
      job.tabId = tab.id;
      if (job.cancelled) return { cancelled: true };
      const error = await Promise.race([otterLoaded(job), stopped.then(() => 'cancelled')]);
      if (job.cancelled || error === 'cancelled') return { cancelled: true };
      if (error) return { error, ...(error === 'otter_network_error' ? { reason: 'chrome_error_page' } : {}) };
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
        const recoveryDeadline = Math.min(job.deadline, Date.now() + RECOVERY_BUDGET_MS);
        let fastTried = false;
        let anyRecoveryAttempt = false;
        let allTransientLoad = true;
        let lastFailReason = null;
        const recordFailure = rec => {
          anyRecoveryAttempt = true;
          if (!rec?.transient) allTransientLoad = false;
          const r = sanitizeReason(rec?.reason);
          if (r && RECOVERY_REASONS.has(r)) lastFailReason = r;
        };
        const shouldPoisonSeed = r => !['dirty_new_chat_dom', 'page_changed_during_upload'].includes(r?.reason);
        if (!requestedThread && directChatClassic) {
          const fastSeed = await discoverWorkThread(seedThreadUrl);
          if (job.cancelled) return { cancelled: true };
          if (fastSeed) {
            fastTried = true;
            report('preparing_message');
            const fastDeadline = Math.min(recoveryDeadline, Date.now() + 35_000);
            const fastRec = await recoverClassicShell(job, inject, fastSeed, fastDeadline);
            if (fastRec?.error) return { error: fastRec.error, reason: fastRec.reason };
            if (fastRec?.ok) {
              if (job.cancelled) return { cancelled: true };
              job.thread = undefined;
              if (pairing.activateTabs === true) {
                await chrome.tabs.update?.(job.tabId, { active: true })?.catch?.(() => {});
              }
              report('preparing_message');
              const fastRes = await injectRun([prompt, job.deadline, requestedThread, id, runOptions]);
              if (job.cancelled) return { cancelled: true };
              if (fastRes?.code === 'otter_network_error') {
                return { error: 'otter_network_error', reason: sanitizeReason(fastRes.reason) ?? 'chrome_error_page' };
              }
              if (!isPreSubmitFailure(fastRes)) {
                return { result: fastRes };
              }
              recordFailure({
                reason: sanitizeReason(fastRes?.reason) ?? (fastRes?.code === 'otter_classic_shell' ? 'classic_shell_persisted' : null),
                transient: false,
              });
              if (shouldPoisonSeed(fastRes)) markBadSeed(fastSeed);
            } else {
              if (job.cancelled) return { cancelled: true };
              recordFailure(fastRec);
              if (!fastRec?.transient) markBadSeed(fastSeed);
            }
            if (job.cancelled) return { cancelled: true };
            directChatClassic = false;
          }
        }

        let res;
        if (!fastTried) {
          if (!(await replaceJobTab(job, requestedThread ?? CHAT))) return { cancelled: true };
          const error = await Promise.race([otterLoaded(job), stopped.then(() => 'cancelled')]);
          if (job.cancelled || error === 'cancelled') return { cancelled: true };
          if (error) return { error, ...(error === 'otter_network_error' ? { reason: 'chrome_error_page' } : {}) };
          job.thread = requestedThread ?? undefined;
          if (pairing.activateTabs === true) {
            await chrome.tabs.update?.(job.tabId, { active: true })?.catch?.(() => {});
          }
          report('preparing_message');
          res = await injectRun([prompt, job.deadline, requestedThread, id, runOptions]);
          if (res?.code === 'otter_network_error') {
            return { error: 'otter_network_error', reason: sanitizeReason(res.reason) ?? 'chrome_error_page' };
          }
        } else {
          res = { code: 'otter_classic_shell' };
        }

        if (res?.code === 'otter_classic_shell' && !requestedThread && !recoveredClassic && !job.cancelled) {
          directChatClassic = true;
          recoveredClassic = true;
          const workSeed = await discoverWorkThread(seedThreadUrl);
          if (job.cancelled) return { cancelled: true };
          if (workSeed) {
            report('preparing_message');
            const workDeadline = Math.min(recoveryDeadline, Date.now() + Math.max(25_000, Math.floor((recoveryDeadline - Date.now()) / 2)));
            const workRec = await recoverClassicShell(job, inject, workSeed, workDeadline);
            if (workRec?.error) return { error: workRec.error, reason: workRec.reason };
            if (workRec?.ok) {
              if (job.cancelled) return { cancelled: true };
              report('preparing_message');
              res = await injectRun([prompt, job.deadline, requestedThread, id, runOptions]);
              if (res?.code === 'otter_network_error') {
                return { error: 'otter_network_error', reason: sanitizeReason(res.reason) ?? 'chrome_error_page' };
              }
              if (isPreSubmitFailure(res)) {
                recordFailure({
                  reason: sanitizeReason(res?.reason) ?? (res?.code === 'otter_classic_shell' ? 'classic_shell_persisted' : null),
                  transient: false,
                });
                if (shouldPoisonSeed(res)) markBadSeed(workSeed);
              }
            } else {
              if (job.cancelled) return { cancelled: true };
              recordFailure(workRec);
              if (!workRec?.transient) markBadSeed(workSeed);
            }
          }
          if (isPreSubmitFailure(res) && !job.cancelled) {
            report('preparing_message');
            const homeRec = await recoverClassicShell(job, inject, HOME, recoveryDeadline);
            if (homeRec?.error) return { error: homeRec.error, reason: homeRec.reason };
            if (homeRec?.ok) {
              if (job.cancelled) return { cancelled: true };
              report('preparing_message');
              res = await injectRun([prompt, job.deadline, requestedThread, id, runOptions]);
              if (res?.code === 'otter_network_error') {
                return { error: 'otter_network_error', reason: sanitizeReason(res.reason) ?? 'chrome_error_page' };
              }
            } else if (!job.cancelled) {
              recordFailure(homeRec);
              const homeReason = sanitizeReason(homeRec?.reason);
              const reason = (homeReason && RECOVERY_REASONS.has(homeReason) ? homeReason : null) ?? lastFailReason;
              if (anyRecoveryAttempt && allTransientLoad) {
                return { error: 'otter_unavailable', reason: reason ?? 'page_not_loaded' };
              }
              return { error: 'otter_work_unavailable', reason: reason ?? 'recovery_budget_exhausted' };
            }
          }
          if (job.cancelled) return { cancelled: true };
          if (res?.code === 'otter_classic_shell') {
            return { error: 'otter_work_unavailable', reason: 'classic_shell_persisted' };
          }
        }
        return { result: res };
      }), stopped.then(() => ({ cancelled: true }))]);

      if (job.cancelled || prepStage?.cancelled || prepStage?.error) return prepStage;
      // With files every runInOtter call above was prepareOnly, which never types or clicks, so a
      // lost result is still a proven pre-send failure.
      if (attachedFiles.length > 0 && prepStage?.result == null) return { error: 'otter_interface', reason: 'script_injection_failed' };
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
        const submitResult = await injectRun([prompt, job.deadline, requestedThread, id, { expectFiles: attachedFiles.length }]);
        return { result: submitResult };
      }), stopped.then(() => ({ cancelled: true }))]);
    };

    const stage = readOnly ? await runReadOnly() : await runPromptJob();
    if (job.cancelled || stage?.cancelled) return;
    // runInOtter returns `submitted: true` right after clicking Send and never returns an error
    // after the click, so an explicit error verdict from this stage proves the prompt was not sent.
    // A missing result (the page navigated or unloaded and the script result was lost) proves
    // nothing: Send may already have been clicked.
    const explicitVerdict = Boolean(stage?.error) || (typeof stage?.result?.code === 'string' && !stage.result.ready);
    const provenUnsent = !readOnly && !clickUnproven && !stage?.result?.submitted && explicitVerdict;
    if (stage?.error) {
      const code = readOnly && stage.error === 'otter_network_error' ? 'otter_read_lost' : stage.error;
      const reason = sanitizeReason(stage.reason);
      reply = {
        type: 'error',
        id,
        code,
        ...(reason ? { reason } : {}),
        ...(provenUnsent ? { sent: false } : {}),
      };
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
      const isClassicResult = result?.code === 'otter_classic_shell';
      const code = isClassicResult ? 'otter_work_unavailable' : result?.code;
      const reason = sanitizeReason(result?.reason) ?? (isClassicResult ? 'classic_shell_persisted' : null);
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
        : {
            type: 'error',
            id,
            code: code ?? 'otter_answer',
            ...(reason ? { reason } : {}),
            ...(provenUnsent ? { sent: false } : {}),
          };
    }
  } catch (error) {
    const classified = classifyBrowserError(error);
    const reason = sanitizeReason(classified.reason);
    const code = job.submitted || readOnly || clickUnproven ? 'otter_read_lost' : classified.code;
    // No click was attempted, or the last attempt returned a pre-click verdict or was refused by
    // Chrome before the script ran: the prompt was provably not sent.
    const provenUnsentCatch = !readOnly && !job.submitted && !clickUnproven;
    reply = {
      type: 'error',
      id,
      code,
      ...(reason ? { reason } : {}),
      ...(provenUnsentCatch ? { sent: false } : {}),
    };
  } finally {
    activeJobs.delete(id);
    const closeFailure = [
      'otter_thread_unavailable',
      'otter_thread_empty',
      'otter_work_unavailable',
      'otter_classic_shell',
      'otter_upload_unavailable',
      'otter_upload_failed',
      'otter_thread_busy',
      'otter_unavailable',
      'otter_network_error',
      'otter_remote_error',
    ].includes(reply?.code);
    const shouldCloseTab = pairing.activateTabs === true || readOnly || !job.thread || closeFailure || (!job.cancelled && reply?.type === 'result');
    if (shouldCloseTab) {
      await removeTab(job.tabId);
    } else if (attachedFiles.length > 0 && job.tabId !== undefined) {
      let clearTimer;
      await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId: job.tabId }, injectImmediately: true, func: clearStagedFiles, args: [id],
        }).catch(() => {}),
        new Promise(resolve => { clearTimer = setTimeout(resolve, 2_000); }),
      ]).finally(() => clearTimeout(clearTimer));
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
  } catch (error) {
    if (controller.signal.aborted) return;
    if (activeJobs.size > 0 && error instanceof TypeError && /fetch|network|err_/i.test(String(error.message))) {
      send(socket, { type: 'error', id, code: 'otter_read_lost', reason: 'proxy_or_network_error' });
      return;
    }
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
