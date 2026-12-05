import { JOB_TIMEOUT_MS, threadUrl, validUuid } from './chat-contract.js';
import { monitorResponse } from './browser-run.js';
import { readOtterRun, runInOtter } from './otter.js';
import * as pairing from './pairing.js';

const CHAT = 'https://otter.ai/otter-chat';
let connection;
let activeJob;
let retry;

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
  job.stopWaiting?.();
}

function announceThread(job, url) {
  if (job.cancelled || job.thread) return;
  const thread = threadUrl(url);
  if (!thread) return;
  job.thread = thread;
  send(job.socket, { type: 'thread', id: job.id, thread_url: thread });
}

chrome.tabs.onUpdated.addListener((tabId, { url }) => {
  const job = activeJob;
  if (job?.submitted && job.tabId === tabId) announceThread(job, url);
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

async function execute(socket, message) {
  const { id, prompt, timeout_ms, thread_url, query_message_uuid: queryMessageUuid, prompt_sha256: promptSha256 } = message;
  const readOnly = message.type === 'fetch_thread';
  if (activeJob) {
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
  const job = { id, socket, requestedThread, deadline: Date.now() + timeout_ms, cancelled: false };
  activeJob = job;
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
  try {
    report('opening_chat');
    const tab = await chrome.tabs.create({ url: requestedThread ?? CHAT, active: pairing.activateTabs === true });
    job.tabId = tab.id;
    if (job.cancelled) return;
    const error = await otterLoaded(job);
    if (job.cancelled) return;
    if (error) {
      reply = { type: 'error', id, code: error };
    } else {
      job.thread = requestedThread ?? undefined;
      const stopped = new Promise(resolve => { job.stopWaiting = resolve; });
      const inject = async (func, args) => {
        const frames = await Promise.race([chrome.scripting.executeScript({
          target: { tabId: job.tabId }, injectImmediately: true, func, args,
        }), stopped]);
        return frames?.[0]?.result;
      };
      report('preparing_message');
      const runOptions = readOnly && (queryMessageUuid || promptSha256)
        ? { ...(queryMessageUuid ? { queryMessageUuid } : {}), ...(promptSha256 ? { promptSha256 } : {}) }
        : null;
      let result = await inject(runInOtter, [readOnly ? null : prompt, job.deadline, requestedThread, id, runOptions]);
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
      reply = result?.text
        ? {
            type: 'result',
            id,
            text: result.text,
            thread_url: result.thread_url,
            ...(result.matched_turn ? { matched_turn: true } : {}),
            ...(validUuid(result.query_message_uuid) ? { query_message_uuid: result.query_message_uuid.toLowerCase() } : {}),
          }
        : { type: 'error', id, code: result?.code ?? 'otter_answer' };
    }
  } catch {
    reply = { type: 'error', id, code: 'otter_interface' };
  } finally {
    const closeFailure = [
      'otter_thread_unavailable',
      'otter_thread_empty',
      'otter_work_unavailable',
      'otter_thread_busy',
      'otter_unavailable',
      'otter_remote_error',
    ].includes(reply?.code);
    if (readOnly || !job.thread || closeFailure || (!job.cancelled && reply?.type === 'result')) {
      await removeTab(job.tabId);
    }
    activeJob = undefined;
    if (connection !== socket) connect();
  }
  if (!job.cancelled) send(socket, reply);
}

function connect() {
  if (activeJob || (connection && connection.readyState <= WebSocket.OPEN)) return;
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
      supports_threads: true,
      supports_progress: true,
      supports_work: true,
    });
    heartbeat = setInterval(() => {
      if (Date.now() - lastResponse > 35_000) socket.close();
      else send(socket, { type: 'ping' });
    }, 15_000);
  };
  socket.onmessage = ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { socket.close(); return; }
    lastResponse = Date.now();
    if (message?.type === 'ready') {
      paired = true;
      badge(true);
    }
    if (paired && (message?.type === 'run' || message?.type === 'fetch_thread')) void execute(socket, message);
    if (paired && message?.type === 'cancel' && activeJob?.id === message.id) cancel(activeJob);
  };
  socket.onerror = () => socket.close();
  socket.onclose = () => {
    clearInterval(heartbeat);
    if (connection !== socket) return;
    if (activeJob) cancel(activeJob);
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
