import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import {
  JOB_TIMEOUT_MS, LEGACY_JOB_TIMEOUT_MS, MAX_CONCURRENT_JOBS, THREAD_READ_TIMEOUT_MS, UPLOAD_CHUNK_BYTES,
} from '../extension/chat-contract.js';
import {
  assertOtterPromptLength, fetchThreadSchema, GatewayError, jobPhaseSchema,
  MAX_ANSWER, MODEL, prepareCompletion, prepareSubmission, statusInputSchema, threadUrl, validUuid, VERSION,
} from './contract.mjs';
import { createJobStore } from './jobs.mjs';
import { cleanupUploadStage, readStagedChunk, stageFiles } from './uploads.mjs';

const LOOPBACK = '127.0.0.1';
const MAX_BODY = 256 * 1024;
// Recovery reads share the worker's read pool with agents' otter_fetch_thread calls.
const MAX_RECOVERY_READS = 2;
// Recovering turns no longer hold a browser tab, but Otter may still be generating them.
const RECOVERY_EXTRA_SLOTS = 2;
const RECOVERY_TICK_MS = 5_000;
// Circuit breaker: repeated pre-send failures of the browser session (VPN drop, Work not
// selectable, login lost) pause dispatch instead of failing every queued job within seconds.
const BREAKER_CODES = new Set([
  'otter_work_unavailable', 'otter_unavailable', 'otter_network_error', 'otter_interface', 'otter_classic_shell', 'otter_login',
]);
const BREAKER_THRESHOLD = 3;
const BREAKER_WINDOW_MS = 120_000;
const BREAKER_PAUSES_MS = [60_000, 120_000, 300_000];
// The breaker measures time on a monotonic clock, so a wall-clock step (NTP) cannot stretch a pause.
const mono = () => performance.now();
// A probe ending with one of these says nothing about the Otter session: the next job probes.
const BREAKER_NO_EVIDENCE = new Set([
  'browser_upgrade_required', 'browser_offline', 'browser_busy', 'browser_disconnected', 'otter_timeout',
  'otter_idle_timeout', 'outcome_unknown', 'job_store_unavailable', 'client_cancelled',
]);
// The browser starts its own deadline after the gateway does; give its final answer time to arrive.
const runGraceMs = deadlineMs => Math.min(30_000, Math.round(deadlineMs / 30));
const errors = {
  browser_offline: [503, 'The browser worker is offline. Open Chromium with the Otter2API extension enabled, or start headless mode with Start-Headless.cmd.'],
  browser_busy: [409, 'The browser worker is finishing a previous Otter task.'],
  browser_disconnected: [502, 'The browser disconnected during the run. Check Otter chat history before retrying.'],
  otter_timeout: [504, 'The gateway did not capture a completed answer before the 15-minute deadline. Large text attachments (over ~300 KB per job) often need longer: call otter_fetch_thread with this job_id later instead of resubmitting.'],
  otter_idle_timeout: [504, 'No visible response progress was detected before the inactivity limit and the final check found no completed answer. Read the existing chat before retrying.'],
  otter_unavailable: [503, 'Otter Chat did not finish loading before the message was sent. The task was NOT submitted — safe to retry.'],
  otter_network_error: [503, 'Browser could not reach otter.ai (network, VPN, or system proxy error). Check internet, VPN, or Windows proxy settings and retry. The message was NOT sent.'],
  otter_not_submitted: [409, 'This job was never submitted to Otter. Do not reuse an earlier chat reply; submit a new job instead.'],
  otter_read_lost: [502, 'The browser lost the page state after submission. Read the existing chat before retrying.'],
  otter_login: [503, 'Sign in to Otter in the browser profile used by Otter2API, or run .\\Start-Headless.cmd -Login for headless mode.'],
  otter_interface: [502, 'The Otter Chat composer or send control could not be used.'],
  otter_work_unavailable: [409, 'Otter Work could not be selected in this browser session. The message was not sent.'],
  otter_classic_shell: [503, 'Otter loaded the classic chat UI instead of Work mode. The message was not sent.'],
  otter_upload_unavailable: [409, 'Local file upload is unavailable in this Otter session. The message was not sent.'],
  otter_upload_failed: [502, 'Otter rejected or failed to process one or more attached files. The message was not sent.'],
  otter_blocked: [502, 'Otter stopped the run or requested an action in its web interface.'],
  otter_remote_error: [502, 'Otter returned an error instead of a completed answer for this turn. Open the chat or retry in a new turn.'],
  otter_answer: [502, 'A complete Otter answer could not be read from the browser.'],
  otter_thread_url: [502, 'Otter returned an answer without a usable chat link. Check Otter history before retrying.'],
  otter_thread_unavailable: [409, 'The saved Otter chat is unavailable or has an unfinished turn. Check the saved chat before retrying.'],
  otter_thread_busy: [409, 'This shared Otter chat is still finishing an earlier turn. Recover that turn with otter_fetch_thread before sending a new task.'],
  otter_thread_empty: [409, 'The saved Otter link opened the new-chat screen. Check access from the signed-in Otter account. Use a new conversation_key only if you intend to start a new chat.'],
  otter_thread_generating: [409, 'Otter is still actively generating the response in this chat. Poll otter_fetch_thread again shortly.'],
  otter_thread_pending: [409, 'The latest message in this chat has no readable completed answer yet. Try the read again later.'],
  otter_thread_missing: [404, 'This job has no saved Otter chat link.'],
  browser_upgrade_required: [503, 'Reload the Otter2API extension or restart Start-Headless.cmd to update the browser worker.'],
  job_store_unavailable: [503, 'Could not save the Otter chat. Check the gateway log and Otter history.'],
  client_cancelled: [499, 'The client cancelled the task.'],
};

const errorReasons = {
  chrome_error_page: [['otter_network_error', 'otter_read_lost'], 'Chrome showed an error page instead of loading otter.ai'],
  proxy_or_network_error: [['otter_network_error', 'otter_read_lost'], 'network or proxy connection failed'],
  host_access_denied: [['otter_unavailable', 'otter_read_lost'], 'Chrome blocked script access on the redirected page'],
  tab_closed: [['otter_unavailable', 'otter_read_lost'], 'browser tab was closed before completion'],
  frame_removed: [['otter_unavailable', 'otter_read_lost'], 'browser frame navigated away during execution'],
  script_injection_failed: [['otter_interface', 'otter_read_lost'], 'extension script injection failed'],
  unexpected_chat_url: [['otter_interface'], 'page navigated away from expected Otter chat URL'],
  composer_not_found: [['otter_interface'], 'chat input box did not render in time'],
  dirty_new_chat_dom: [['otter_interface'], 'new-chat tab still contained previous turn controls'],
  composer_insert_failed: [['otter_interface'], 'could not insert prompt text into chat input'],
  page_changed_during_upload: [['otter_interface'], 'chat state changed while uploading attachments'],
  send_button_unavailable: [['otter_interface'], 'send button stayed disabled or disappeared'],
  page_not_loaded: [['otter_unavailable', 'otter_work_unavailable', 'otter_read_lost'], 'Otter UI shell did not finish rendering before timeout'],
  seed_tab_timeout: [['otter_unavailable', 'otter_work_unavailable'], 'seed chat tab timed out before becoming ready'],
  recovery_budget_exhausted: [['otter_work_unavailable', 'otter_unavailable'], 'recovery time budget expired before reaching Otter Work'],
  sidebar_not_found: [['otter_work_unavailable'], 'AI Chat sidebar button was missing from the loaded page'],
  new_chat_nav_failed: [['otter_work_unavailable'], 'sidebar recovery could not open a clean Work chat tab'],
  classic_shell_persisted: [['otter_work_unavailable'], 'Otter remained in the classic chat shell after recovery'],
  work_toggle_unavailable: [['otter_work_unavailable'], 'Work mode toggle was missing or disabled on the chat page'],
  upload_staging_incomplete: [['otter_upload_failed'], 'file staging did not finish before upload'],
  upload_rejected_by_otter: [['otter_upload_failed'], 'Otter rejected or failed importing an attached file'],
  upload_not_started: [['otter_upload_failed'], 'Otter file upload did not start within 12s'],
  upload_partial_limit: [['otter_upload_failed'], 'Otter accepted fewer files than attached (often the ~10-file cumulative limit per chat — rotate conversation_key with -r2 and retry)'],
  upload_timeout: [['otter_upload_failed'], 'file upload timed out before Otter finished processing (if reusing a chat with prior files, rotate conversation_key with -r2)'],
  thread_not_rendered: [['otter_thread_unavailable'], 'the saved chat has history but did not render in this tab; the message was not sent'],
  query_uuid_mismatch: [['otter_answer'], 'the captured answer belongs to a different message than the one this job sent'],
};

function failure(code, reason) {
  const known = Object.hasOwn(errors, code) ? code : 'otter_answer';
  const [status, message] = errors[known];
  const entry = typeof reason === 'string' && Object.hasOwn(errorReasons, reason) ? errorReasons[reason] : null;
  const detail = entry && entry[0].includes(known) ? entry[1] : null;
  const combined = detail ? `${message} (${detail})` : message;
  const error = new GatewayError(status, known, combined.length > 500 ? `${combined.slice(0, 497)}...` : combined);
  if (detail) error.reason = reason;
  return error;
}

function equals(input, expected) {
  if (typeof input !== 'string') return false;
  const left = Buffer.from(input);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function json(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new GatewayError(415, 'invalid_content_type', 'Use application/json.');
  }
  if (Number(req.headers['content-length']) > MAX_BODY) {
    throw new GatewayError(413, 'request_too_large', 'The request body is too large.');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.resume();
      throw new GatewayError(413, 'request_too_large', 'The request body is too large.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new GatewayError(400, 'invalid_request', 'The request body is not valid JSON.');
  }
}

export function createGateway({
  apiToken, workerToken, workerOrigin, timeoutMs = 240_000, jobTimeoutMs = JOB_TIMEOUT_MS, ackTimeoutMs = 20_000, jobsDir, onJobError = () => {},
  onLog = () => {}, recoveryTickMs = RECOVERY_TICK_MS, storeOptions = {}, breakerPausesMs = BREAKER_PAUSES_MS,
  breakerThreshold = BREAKER_THRESHOLD,
}) {
  const MAX_CONCURRENT_READS = 8;
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  const activeRuns = new Map();
  const dispatchTasks = new Set();
  const pendingReads = new Map();
  const recoveryReads = new Set();
  let worker = null;
  let workerSupportsThreads = false;
  let workerSupportsProgress = false;
  let workerSupportsWork = false;
  let workerSupportsConcurrentReads = false;
  let workerSupportsFiles = false;
  let workerMaxConcurrency = 1;
  let workerMaxTimeoutMs = LEGACY_JOB_TIMEOUT_MS;
  let lastWorkerActivityMs = 0;
  // Becomes true once a worker that can read chat history in parallel has connected; only then
  // can a timed-out turn be recovered without taking a generation slot.
  let recoveryCapable = false;
  let jobs;
  let maintenance;
  let recoveryTimer;
  let deferredPump;
  let deferredPumpAt = Infinity;
  const breaker = { failures: [], open: false, level: 0, pausedUntil: 0, probeJob: undefined, reason: undefined, timer: undefined };
  let storeFailed = false;
  let closing = false;
  let closePromise;
  const blockedUploadRoots = jobsDir
    ? [jobsDir, ...(basename(resolve(jobsDir, '..')) === '.runtime' ? [resolve(jobsDir, '..')] : [])]
    : [];

  function reportStoreError() {
    if (!storeFailed) onJobError();
    storeFailed = true;
  }

  function requireStore() {
    if (!jobs || storeFailed) throw new GatewayError(503, 'job_store_unavailable', 'Background job storage is unavailable. Check the gateway log.');
    return jobs;
  }

  async function useStore(action) {
    const store = requireStore();
    try { return await action(store); } catch (error) {
      if (error instanceof GatewayError) throw error;
      reportStoreError();
      throw new GatewayError(503, 'job_store_unavailable', 'Background job storage could not complete the operation. Check the gateway log.');
    }
  }

  function resetBreaker(why) {
    if (breaker.open) onLog('INFO', `Dispatch resumed (${why}).`);
    clearTimeout(breaker.timer);
    Object.assign(breaker, { failures: [], open: false, level: 0, pausedUntil: 0, probeJob: undefined, reason: undefined, timer: undefined });
  }

  function tripBreaker(code) {
    const pause = breakerPausesMs[Math.min(breaker.level, breakerPausesMs.length - 1)];
    breaker.level++;
    breaker.open = true;
    breaker.reason = code;
    breaker.probeJob = undefined;
    breaker.pausedUntil = mono() + pause;
    onLog('WARN', `Dispatch paused for ${Math.round(pause / 1000)} s after repeated ${code} failures; one probe job runs next.`);
    armBreakerTimer(pause);
  }

  function armBreakerTimer(ms) {
    clearTimeout(breaker.timer);
    breaker.timer = setTimeout(() => { breaker.timer = undefined; pump(); }, Math.max(0, ms) + 10);
    breaker.timer.unref?.();
  }

  /** Records a pre-send browser failure; returns true when dispatch is (now) paused. */
  function recordBreakerFailure(code, jobId) {
    const timestamp = mono();
    if (breaker.open) {
      // The probe failed the same way: pause longer. Other in-flight jobs only wait.
      if (breaker.probeJob === jobId) tripBreaker(code);
      return true;
    }
    // Count distinct jobs: one job retrying against its own broken chat must not pause every lane.
    breaker.failures = breaker.failures.filter(entry => timestamp - entry.at < BREAKER_WINDOW_MS && entry.jobId !== jobId);
    breaker.failures.push({ at: timestamp, jobId });
    if (breaker.failures.length >= breakerThreshold) {
      tripBreaker(code);
      return true;
    }
    return false;
  }

  function breakerSuccess() {
    const wasOpen = breaker.open;
    if (wasOpen || breaker.failures.length) resetBreaker('the browser sent a message again');
    if (wasOpen) queueMicrotask(pump);
  }

  // Jobs the connected browser cannot run wait in the queue instead of failing in a burst.
  const workerCanRun = job => workerSupportsWork && (!job.conversation_key || workerSupportsThreads) &&
    (!job.attachments?.length || workerSupportsFiles);

  function pump() {
    if (closing || !jobs || storeFailed || worker?.readyState !== WebSocket.OPEN) return;
    while (activeRuns.size < workerMaxConcurrency) {
      if (breaker.open) {
        // While paused nothing runs; afterwards exactly one probe runs until it sends or fails.
        if (mono() < breaker.pausedUntil) {
          // A timer that fired a little early must not leave the pause without a timer.
          if (!breaker.timer) armBreakerTimer(breaker.pausedUntil - mono());
          return;
        }
        if (breaker.probeJob) return;
      }
      let recovering = 0;
      try { recovering = jobs.recoveringCount(); } catch { reportStoreError(); return; }
      // Turns being recovered may still generate on Otter's side, so they borrow capacity, but
      // never more than leaves two live slots: a lost turn must not stall the whole queue.
      const limit = Math.max(Math.min(2, workerMaxConcurrency), workerMaxConcurrency + RECOVERY_EXTRA_SLOTS - recovering);
      if (activeRuns.size >= limit) return;
      let next;
      try { next = jobs.takeNext({ canRun: workerCanRun }); } catch { reportStoreError(); return; }
      if (!next) {
        scheduleDeferredPump();
        return;
      }
      if (breaker.open) breaker.probeJob = next.job_id;

      const task = (async () => {
        let result;
        try {
          assertOtterPromptLength(next.prompt);
          if (next.conversation_key && !workerSupportsThreads) throw failure('browser_upgrade_required');
          if (next.attachments?.length && !workerSupportsFiles) throw failure('browser_upgrade_required');
          const seedThread = !next.otter_thread_url ? jobs.latestWorkThread() : undefined;
          result = await run(next.prompt, new AbortController().signal, {
            jobId: next.job_id,
            deadlineMs: Math.min(jobTimeoutMs, workerMaxTimeoutMs),
            thread: next.otter_thread_url,
            ...(seedThread ? { seedThread } : {}),
            attachments: next.attachments,
            uploadsRoot: jobs.uploadsDir(),
            stageId: next.upload_stage_id,
            onThread: url => jobs.linkThread(next.job_id, url),
            onProgress: phase => jobs.reportProgress(next.job_id, phase),
            onSubmitted: queryUuid => {
              jobs.markSubmitted(next.job_id, queryUuid);
              breakerSuccess();
            },
          });
          if (!result.url) throw failure('otter_thread_url');
        } catch (error) {
          // On shutdown the job stays `running`; the next start recovers or settles it.
          if (closing) return;
          const detail = error instanceof GatewayError ? error : failure('otter_answer');
          const sent = jobs.lookupForThreadRead(next.job_id).submitted === true;
          let requeueMs;
          if (BREAKER_CODES.has(detail.code) && !sent) {
            // Jobs that fail while the session is broken go back to the queue and wait for the probe.
            if (recordBreakerFailure(detail.code, next.job_id)) requeueMs = Math.max(1_000, breaker.pausedUntil - mono());
          } else if (breaker.open && breaker.probeJob === next.job_id) {
            if (BREAKER_NO_EVIDENCE.has(detail.code)) breaker.probeJob = undefined;
            else resetBreaker(`probe ended with ${detail.code}`);
          }
          const outcome = jobs.settleFailure(next.job_id, {
            code: detail.code, message: detail.message, ...(detail.reason ? { reason: detail.reason } : {}),
            ...(detail.sent === false ? { sent: false } : {}),
          }, { recover: recoveryCapable, ...(requeueMs ? { requeueMs } : {}) });
          if (breaker.probeJob === next.job_id && outcome !== 'requeued') breaker.probeJob = undefined;
          if (outcome === 'recovering') {
            onLog('INFO', `Job ${next.job_id} ended with ${detail.code} after submission; recovering the answer from the Otter chat.`);
            scheduleRecovery();
          } else if (outcome === 'requeued') {
            scheduleDeferredPump();
          }
          return;
        }
        if (result.queryUuid) jobs.markSubmitted(next.job_id, result.queryUuid);
        const storedUuid = jobs.lookupForThreadRead(next.job_id).query_message_uuid;
        if (result.queryUuid && storedUuid && result.queryUuid !== storedUuid) {
          // Never hand out an answer that belongs to another turn: read this turn again by the
          // message id it was sent with (automatic recovery), or fail with a pointer to the chat.
          onLog('WARN', `Job ${next.job_id}: the captured answer reports message ${result.queryUuid}, but the job was sent as ${storedUuid}; recovering the turn by its message id.`);
          breakerSuccess();
          const mismatch = failure('otter_answer', 'query_uuid_mismatch');
          const outcome = jobs.settleFailure(next.job_id, {
            code: mismatch.code, message: mismatch.message, reason: 'query_uuid_mismatch',
          }, { recover: recoveryCapable });
          if (outcome === 'recovering') scheduleRecovery();
          return;
        }
        jobs.complete(next, { answer: result.content, otter_thread_url: result.url });
        breakerSuccess();
      })().catch(reportStoreError).finally(() => {
        dispatchTasks.delete(task);
        pump();
      });
      dispatchTasks.add(task);
    }
  }

  function scheduleDeferredPump() {
    if (closing || !jobs || storeFailed) return;
    let delay;
    try { delay = jobs.nextDispatchDelay(); } catch { return; }
    if (delay === undefined) return;
    const target = Date.now() + Math.max(50, delay + 10);
    // Keep an existing timer unless the new retry is due earlier.
    if (deferredPump && deferredPumpAt <= target) return;
    clearTimeout(deferredPump);
    deferredPumpAt = target;
    deferredPump = setTimeout(() => {
      deferredPump = undefined;
      deferredPumpAt = Infinity;
      pump();
    }, target - Date.now());
    deferredPump.unref?.();
  }

  function scheduleRecovery(delay = 0) {
    if (closing) return;
    setTimeout(recoverDue, delay).unref?.();
  }

  function recoverDue() {
    if (closing || !jobs || storeFailed || !recoveryCapable) return;
    if (worker?.readyState !== WebSocket.OPEN || !workerSupportsConcurrentReads) return;
    let due;
    try {
      jobs.maintain();
      due = jobs.dueRecoveries(MAX_RECOVERY_READS - recoveryReads.size);
    } catch { reportStoreError(); return; }
    for (const item of due) {
      if (recoveryReads.has(item.job_id) || recoveryReads.size >= MAX_RECOVERY_READS) continue;
      if (pendingReads.size >= MAX_CONCURRENT_READS) break;
      recoveryReads.add(item.job_id);
      jobs.trackRecoveryRead(item.job_id, true);
      void (async () => {
        try {
          // Only the exact message id is used: a prompt hash could match an older identical turn.
          const result = await runRead(new AbortController().signal, {
            thread: item.otter_thread_url,
            queryMessageUuid: item.query_message_uuid,
          });
          if (closing) return;
          if (result.matchedTurn && jobs.completeRecovery(item.job_id, { answer: result.content, otter_thread_url: result.url })) {
            onLog('INFO', `Job ${item.job_id} recovered from the Otter chat.`);
          } else {
            jobs.rescheduleRecovery(item.job_id);
          }
        } catch (error) {
          if (closing) return;
          const code = error instanceof GatewayError ? error.code : 'otter_answer';
          if (code === 'otter_remote_error' || code === 'otter_blocked') {
            const detail = failure(code);
            jobs.failRecovery(item.job_id, { code: detail.code, message: detail.message });
          } else {
            const transient = code.startsWith('browser_') || code === 'otter_login' || code === 'otter_read_lost';
            jobs.rescheduleRecovery(item.job_id, { transient });
          }
        } finally {
          recoveryReads.delete(item.job_id);
          jobs.trackRecoveryRead(item.job_id, false);
          pump();
        }
      })().catch(reportStoreError);
    }
  }

  function browserBusyError() {
    const oldest = activeRuns.values().next().value;
    const busyFor = oldest ? Math.max(0, Math.round((Date.now() - oldest.startedMs) / 1000)) : 0;
    const queued = jobs && !storeFailed ? jobs.queuedCount() : 0;
    const [, baseMessage] = errors.browser_busy;
    return new GatewayError(409, 'browser_busy',
      `${baseMessage} (active_job_id=${oldest?.jobId ?? oldest?.id ?? 'unknown'}, active_jobs=${activeRuns.size}/${workerMaxConcurrency}, phase=${oldest?.phase ?? 'starting'}, busy_for=${busyFor}s, queued_jobs=${queued})`);
  }

  function send(socket, payload) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  }

  function run(prompt, signal, {
    jobId, deadlineMs = timeoutMs, thread, seedThread, queryMessageUuid, promptSha256,
    attachments, uploadsRoot, stageId,
    onThread, onProgress, onSubmitted,
  } = {}) {
    if (signal.aborted) throw failure('client_cancelled');
    if (worker?.readyState !== WebSocket.OPEN) throw failure('browser_offline');
    if (prompt !== undefined && !workerSupportsWork) throw failure('browser_upgrade_required');
    if (attachments?.length && !workerSupportsFiles) throw failure('browser_upgrade_required');
    if (activeRuns.size >= workerMaxConcurrency) throw browserBusyError();

    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const owner = worker;
      let settled = false;
      let entry;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (entry?.ackTimer) clearTimeout(entry.ackTimer);
        signal.removeEventListener('abort', abort);
        activeRuns.delete(id);
        if (error) reject(error);
        else resolve(result);
        queueMicrotask(pump);
      };
      const cancel = (code, { recycleSocket = false } = {}) => {
        send(owner, { type: 'cancel', id });
        finish(failure(code));
        if (recycleSocket) owner.close(1012);
      };
      const abort = () => cancel('client_cancelled', { recycleSocket: !workerSupportsConcurrentReads && activeRuns.size <= 1 });
      const timer = setTimeout(
        () => cancel('otter_timeout', { recycleSocket: !workerSupportsConcurrentReads && activeRuns.size <= 1 }),
        deadlineMs + runGraceMs(deadlineMs),
      );
      const effectiveAckMs = ackTimeoutMs;
      // An acknowledgement window as long as the run itself adds nothing: the run deadline decides.
      const ackTimer = prompt !== undefined && workerSupportsProgress && ackTimeoutMs > 0 && ackTimeoutMs < deadlineMs
        ? setTimeout(() => {
            const workerSilent = Date.now() - lastWorkerActivityMs >= effectiveAckMs;
            cancel('browser_disconnected', { recycleSocket: workerSilent || activeRuns.size <= 1 });
          }, effectiveAckMs)
        : null;
      function linkThread(url) {
        if (entry.thread) return true;
        try { onThread?.(url); } catch {
          reportStoreError();
          cancel('job_store_unavailable');
          return false;
        }
        entry.thread = url;
        return true;
      }
      function reportProgress(phase) {
        if (entry) entry.phase = phase;
        try { onProgress?.(phase); } catch {
          reportStoreError();
          cancel('job_store_unavailable');
        }
      }
      function markSubmitted(queryUuid) {
        try { onSubmitted?.(queryUuid); } catch {
          reportStoreError();
          cancel('job_store_unavailable');
        }
      }
      entry = {
        id, jobId, owner, finish, thread, startedMs: Date.now(), phase: 'starting', ackTimer,
        attachments, uploadsRoot, stageId,
        linkThread, reportProgress, markSubmitted,
      };
      activeRuns.set(id, entry);
      signal.addEventListener('abort', abort, { once: true });
      send(owner, {
        ...(prompt === undefined
          ? {
              type: 'fetch_thread',
              ...(queryMessageUuid ? { query_message_uuid: queryMessageUuid } : {}),
              ...(promptSha256 ? { prompt_sha256: promptSha256 } : {}),
            }
          : {
              type: 'run',
              mode: 'work',
              prompt,
              ...(seedThread && !thread ? { seed_thread_url: seedThread } : {}),
              ...(attachments?.length ? {
                files: attachments.map(({ id: fileId, name, mime, size }) => ({ id: fileId, name, mime, size })),
              } : {}),
            }),
        id,
        timeout_ms: deadlineMs,
        thread_url: thread,
      });
    });
  }

  function runRead(signal, { deadlineMs = THREAD_READ_TIMEOUT_MS, thread, queryMessageUuid, promptSha256 } = {}) {
    if (signal.aborted) throw failure('client_cancelled');
    if (worker?.readyState !== WebSocket.OPEN) throw failure('browser_offline');
    if (!workerSupportsProgress) throw failure('browser_upgrade_required');
    if (pendingReads.size >= MAX_CONCURRENT_READS) throw failure('browser_busy');

    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const owner = worker;
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        pendingReads.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = code => {
        send(owner, { type: 'cancel', id });
        finish(failure(code));
      };
      const abort = () => cancel('client_cancelled');
      const timer = setTimeout(() => cancel('otter_timeout'), deadlineMs);
      pendingReads.set(id, { id, owner, finish });
      signal.addEventListener('abort', abort, { once: true });
      send(owner, {
        type: 'fetch_thread',
        id,
        timeout_ms: deadlineMs,
        thread_url: thread,
        ...(queryMessageUuid ? { query_message_uuid: queryMessageUuid } : {}),
        ...(promptSha256 ? { prompt_sha256: promptSha256 } : {}),
      });
    });
  }

  function attach(socket) {
    const authenticateBy = setTimeout(() => socket.close(1008), 3_000);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(authenticateBy);
      if (worker === socket) {
        worker = null;
        workerSupportsThreads = false;
        workerSupportsProgress = false;
        workerSupportsWork = false;
        workerSupportsConcurrentReads = false;
        workerSupportsFiles = false;
        workerMaxConcurrency = 1;
        workerMaxTimeoutMs = LEGACY_JOB_TIMEOUT_MS;
      }
      for (const activeJob of [...activeRuns.values()]) {
        if (activeJob.owner === socket) activeJob.finish(failure('browser_disconnected'));
      }
      for (const read of [...pendingReads.values()]) {
        if (read.owner === socket) read.finish(failure('browser_disconnected'));
      }
    });
    socket.on('message', (data, binary) => {
      let msg;
      try {
        if (binary) throw new Error('binary');
        msg = JSON.parse(data.toString());
      } catch {
        socket.close(1008);
        return;
      }
      if (worker !== socket) {
        if (worker?.readyState === WebSocket.OPEN || msg?.type !== 'hello' || !equals(msg.token, workerToken)) {
          socket.close(1008);
          return;
        }
        clearTimeout(authenticateBy);
        worker = socket;
        lastWorkerActivityMs = Date.now();
        workerSupportsThreads = msg.supports_threads === true;
        workerSupportsProgress = msg.supports_progress === true;
        workerSupportsWork = msg.supports_work === true;
        resetBreaker('a browser worker connected');
        workerSupportsConcurrentReads = msg.supports_concurrent_reads === true;
        workerSupportsFiles = msg.supports_files === true;
        workerMaxConcurrency = Number.isInteger(msg.max_concurrency) && msg.max_concurrency >= 1
          ? Math.min(msg.max_concurrency, MAX_CONCURRENT_JOBS)
          : 1;
        workerMaxTimeoutMs = Number.isInteger(msg.max_timeout_ms) && msg.max_timeout_ms >= LEGACY_JOB_TIMEOUT_MS
          ? Math.min(msg.max_timeout_ms, JOB_TIMEOUT_MS)
          : (workerSupportsProgress ? 600_000 : LEGACY_JOB_TIMEOUT_MS);
        if (workerSupportsConcurrentReads) recoveryCapable = true;
        send(socket, { type: 'ready' });
        pump();
        scheduleRecovery();
        return;
      }
      lastWorkerActivityMs = Date.now();
      const activeJob = typeof msg?.id === 'string' ? activeRuns.get(msg.id) : null;
      if (msg?.type === 'ping') {
        send(socket, { type: 'pong' });
      } else if (activeJob && activeJob.owner === socket) {
        if (activeJob.ackTimer) {
          clearTimeout(activeJob.ackTimer);
          activeJob.ackTimer = null;
        }
        if (msg.type === 'file_chunk_req') {
          const reqId = typeof msg.req_id === 'string' && msg.req_id.length <= 80 ? msg.req_id : null;
          if (reqId) {
            void (async () => {
              const att = activeJob.attachments?.find(item => item.id === msg.file_id);
              const chunk = att && activeJob.uploadsRoot && activeJob.stageId
                ? await readStagedChunk(activeJob.uploadsRoot, activeJob.stageId, att.stored_name, msg.offset, UPLOAD_CHUNK_BYTES)
                : null;
              send(socket, chunk
                ? { type: 'file_chunk_res', req_id: reqId, data_b64: chunk.data_b64, bytes: chunk.bytesRead, eof: chunk.eof }
                : { type: 'file_chunk_res', req_id: reqId, error: 'file_unavailable' });
            })();
          }
          return;
        }
        if (msg.type === 'progress') {
          const phase = jobPhaseSchema.safeParse(msg.phase);
          if (phase.success) activeJob.reportProgress(phase.data);
        }
        if (msg.type === 'submitted') {
          const queryUuid = validUuid(msg.query_message_uuid) ? msg.query_message_uuid.toLowerCase() : undefined;
          activeJob.markSubmitted(queryUuid);
        }
        if (msg.type === 'thread' && !activeJob.thread) {
          const url = threadUrl(msg.thread_url);
          if (url) activeJob.linkThread(url);
        }
        if (msg.type === 'error') {
          const error = failure(msg.code, msg.reason);
          // Only the browser can prove that Send was never clicked.
          if (msg.sent === false) error.sent = false;
          activeJob.finish(error);
        }
        if (msg.type === 'result') {
          const content = typeof msg.text === 'string' ? msg.text.trim() : '';
          const url = threadUrl(msg.thread_url);
          const queryUuid = validUuid(msg.query_message_uuid) ? msg.query_message_uuid.toLowerCase() : undefined;
          const matchedTurn = msg.matched_turn === true;
          if (!content || content.length > MAX_ANSWER) activeJob.finish(failure('otter_answer'));
          else if (activeJob.thread && activeJob.thread !== url) activeJob.finish(failure('otter_thread_url'));
          else if (!url || activeJob.linkThread(url)) activeJob.finish(null, { id: activeJob.id, content, url, queryUuid, matchedTurn });
        }
      } else {
        const pendingRead = typeof msg?.id === 'string' ? pendingReads.get(msg.id) : null;
        if (pendingRead && pendingRead.owner === socket) {
          if (msg.type === 'error') pendingRead.finish(failure(msg.code, msg.reason));
          if (msg.type === 'result') {
            const content = typeof msg.text === 'string' ? msg.text.trim() : '';
            const url = threadUrl(msg.thread_url);
            const matchedTurn = msg.matched_turn === true;
            if (!content || content.length > MAX_ANSWER) pendingRead.finish(failure('otter_answer'));
            else if (!url) pendingRead.finish(failure('otter_thread_url'));
            else pendingRead.finish(null, { id: pendingRead.id, content, url, matchedTurn });
          }
        }
      }
    });
  }

  function hostMatches(req) {
    return req.headers.host === `${LOOPBACK}:${req.socket.localPort}`;
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const caller = new AbortController();
    res.on('close', () => caller.abort());
    try {
      if (!hostMatches(req) || req.headers.origin !== undefined) {
        throw new GatewayError(403, 'forbidden_origin', 'Use the loopback API from a local client.');
      }
      if (!equals(req.headers.authorization, `Bearer ${apiToken}`)) {
        throw new GatewayError(401, 'unauthorized', 'A valid local API key is required.');
      }
      if (req.method === 'GET' && req.url === '/health') {
        const connected = worker?.readyState === WebSocket.OPEN;
        return json(res, 200, {
          status: 'ok',
          version: VERSION,
          browser_connected: connected,
          browser_work_ready: connected && workerSupportsWork,
          browser_files_ready: connected && workerSupportsFiles,
          busy: activeRuns.size > 0,
          saturated: connected ? activeRuns.size >= workerMaxConcurrency : false,
          active_jobs: activeRuns.size,
          max_concurrency: connected ? workerMaxConcurrency : 0,
          queued_jobs: jobs && !storeFailed ? jobs.queuedCount() : null,
          ...(connected && jobs && !storeFailed && jobs.queuedCount(job => !workerCanRun(job))
            ? { incompatible_queued_jobs: jobs.queuedCount(job => !workerCanRun(job)) }
            : {}),
          ...(breaker.open ? {
            dispatch_paused: true,
            pause_reason: breaker.reason,
            resume_at: new Date(Date.now() + Math.max(0, breaker.pausedUntil - mono())).toISOString(),
            ...(breaker.probeJob ? { probe_job_id: breaker.probeJob } : {}),
          } : {}),
          ...(jobs && !storeFailed ? {
            recovering_jobs: jobs.recoveringCount(),
            stored_jobs: jobs.storedCount(),
            ...(jobs.quarantinedCount() ? { quarantined_records: jobs.quarantinedCount() } : {}),
          } : {}),
        });
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        return json(res, 200, { object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'otter2api' }] });
      }
      if (req.method === 'POST' && req.url === '/v1/jobs') {
        const submission = prepareSubmission(await readBody(req));
        if (caller.signal.aborted) return;
        let submitted;
        if (submission.files?.length > 0) {
          const uploadsRoot = await useStore(store => {
            store.maintain();
            if (!store.hasRequest(submission.request_id) && store.pendingCount() >= store.maxPending()) {
              throw new GatewayError(429, 'queue_full', 'The job queue is full.');
            }
            return store.uploadsDir();
          });
          const stageId = randomUUID();
          const staged = await stageFiles(submission.files, uploadsRoot, stageId, { blockedRoots: blockedUploadRoots });
          if (caller.signal.aborted) {
            await cleanupUploadStage(uploadsRoot, stageId);
            return;
          }
          try {
            submitted = await useStore(store => store.submit({
              ...submission,
              attachments: staged.attachments,
              upload_stage_id: stageId,
            }));
            if (!submitted.created) await cleanupUploadStage(uploadsRoot, stageId);
          } catch (error) {
            await cleanupUploadStage(uploadsRoot, stageId);
            throw error;
          }
        } else {
          submitted = await useStore(store => store.submit(submission));
        }
        json(res, submitted.created ? 202 : 200, submitted.job);
        pump();
        return;
      }
      if (req.method === 'GET' && (req.url === '/v1/thread' || req.url?.startsWith('/v1/thread?'))) {
        const url = new URL(req.url, `http://${LOOPBACK}`);
        const input = fetchThreadSchema.safeParse(Object.fromEntries(url.searchParams));
        if (!input.success || url.searchParams.size !== 1) {
          throw new GatewayError(400, 'invalid_request', 'Provide one valid thread_uuid or job_id.');
        }
        if (worker?.readyState !== WebSocket.OPEN) throw failure('browser_offline');
        if (!workerSupportsProgress) throw failure('browser_upgrade_required');
        const { job_id, thread_uuid } = input.data;
        let thread;
        let queryMessageUuid;
        let promptSha256;
        let recoveringJob = false;
        if (thread_uuid) {
          thread = `https://otter.ai/otter-chat?threadUUID=${thread_uuid.toLowerCase()}`;
        } else {
          const meta = await useStore(store => store.lookupForThreadRead(job_id));
          if (meta.submitted === false) throw failure('otter_not_submitted');
          thread = meta.otter_thread_url;
          queryMessageUuid = meta.query_message_uuid;
          recoveringJob = meta.status === 'recovering';
          // When the exact message id is known it is the only key: a prompt hash could match an
          // earlier identical turn of the same chat. The hash serves only jobs without an id.
          promptSha256 = queryMessageUuid ? undefined : meta.prompt_sha256;
        }
        if (!thread) throw failure('otter_thread_missing');
        const readThread = workerSupportsConcurrentReads ? runRead : (sig, opts) => run(undefined, sig, opts);
        const result = await readThread(caller.signal, {
          thread,
          queryMessageUuid,
          promptSha256,
          deadlineMs: THREAD_READ_TIMEOUT_MS,
        });
        // A manual read that matched the exact turn also settles automatic recovery.
        if (recoveringJob && result.matchedTurn && queryMessageUuid) {
          await useStore(store => store.completeRecovery(job_id, { answer: result.content, otter_thread_url: result.url }));
        }
        return json(res, 200, {
          scope: result.matchedTurn ? 'matched_job_turn' : 'latest_in_thread',
          ...(job_id ? { job_id, matches_job: result.matchedTurn === true } : {}),
          otter_thread_url: result.url,
          answer: result.content,
        });
      }
      if (req.method === 'POST' && req.url?.startsWith('/v1/jobs/') && req.url.endsWith('/cancel')) {
        const rawId = req.url.slice('/v1/jobs/'.length, -'/cancel'.length);
        const input = statusInputSchema.safeParse({ job_id: rawId, wait_ms: 0 });
        if (!input.success) throw new GatewayError(400, 'invalid_request', 'Provide a valid job ID.');
        const cancelled = await useStore(store => store.cancel(input.data.job_id));
        pump();
        return json(res, 200, cancelled);
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/jobs/')) {
        const url = new URL(req.url, `http://${LOOPBACK}`);
        const waitMs = url.searchParams.get('wait_ms');
        const input = statusInputSchema.safeParse({
          job_id: url.pathname.slice('/v1/jobs/'.length),
          wait_ms: waitMs === null ? 0 : /^\d{1,5}$/.test(waitMs) ? Number(waitMs) : NaN,
        });
        if (!input.success || url.searchParams.size !== (waitMs === null ? 0 : 1)) {
          throw new GatewayError(400, 'invalid_request', 'Provide a valid job ID and wait_ms between 0 and 25000.');
        }
        const current = await useStore(store => store.status(input.data.job_id, input.data.wait_ms, caller.signal));
        return json(res, 200, current);
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const { prompt, files } = prepareCompletion(await readBody(req));
        if (caller.signal.aborted) return;
        if (jobs && !storeFailed) {
          if (worker?.readyState !== WebSocket.OPEN) throw failure('browser_offline');
          if (!workerSupportsWork || (files.length > 0 && !workerSupportsFiles)) throw failure('browser_upgrade_required');
          let attachments = [];
          let stageId;
          if (files.length > 0) {
            const uploadsRoot = await useStore(store => {
              store.maintain();
              if (store.pendingCount() >= store.maxPending()) {
                throw new GatewayError(429, 'queue_full', 'The job queue is full.');
              }
              return store.uploadsDir();
            });
            stageId = `stage-${randomUUID()}`;
            const staged = await stageFiles(files, uploadsRoot, stageId, { blockedRoots: blockedUploadRoots });
            attachments = staged.attachments;
          }
          let job;
          try {
            ({ job } = await useStore(store => store.submit({
              source_urls: [],
              prompt,
              ...(attachments.length > 0 ? { attachments, upload_stage_id: stageId } : {}),
            })));
          } catch (error) {
            if (stageId) await cleanupUploadStage(jobs.uploadsDir(), stageId);
            throw error;
          }
          pump();
          const deadline = Date.now() + timeoutMs;
          const pending = status => status === 'queued' || status === 'running' || status === 'recovering';
          while (pending(job.status) && !caller.signal.aborted && deadline - Date.now() > 50) {
            job = await useStore(store => store.status(job.job_id, Math.max(1, Math.min(25_000, deadline - Date.now())), caller.signal));
          }
          if (caller.signal.aborted) return;
          if (job.status === 'ready_for_review') {
            return json(res, 200, {
              id: `chatcmpl-${job.job_id}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1_000),
              model: MODEL,
              choices: [{ index: 0, message: { role: 'assistant', content: job.result.answer }, finish_reason: 'stop' }],
              otter_thread_url: job.result.otter_thread_url,
            });
          }
          if (job.status === 'failed') {
            const status = Object.hasOwn(errors, job.error.code) ? errors[job.error.code][0] : 502;
            throw new GatewayError(status, job.error.code, job.error.message);
          }
          throw new GatewayError(504, 'otter_timeout', `${errors.otter_timeout[1]} (job_id ${job.job_id})`);
        }
        let runOptions;
        let cleanupSync;
        if (files.length > 0) {
          if (worker?.readyState !== WebSocket.OPEN) throw failure('browser_offline');
          if (!workerSupportsFiles) throw failure('browser_upgrade_required');
          if (activeRuns.size >= workerMaxConcurrency) throw browserBusyError();
          const uploadsRoot = jobs ? jobs.uploadsDir() : join(tmpdir(), 'otter2api-sync-uploads');
          const stageId = `sync-${randomUUID()}`;
          const staged = await stageFiles(files, uploadsRoot, stageId, { blockedRoots: blockedUploadRoots });
          cleanupSync = () => cleanupUploadStage(uploadsRoot, stageId);
          runOptions = { attachments: staged.attachments, uploadsRoot, stageId };
        }
        let result;
        const seedThread = jobs?.latestWorkThread?.();
        if (seedThread) runOptions = { ...(runOptions ?? {}), seedThread };
        try {
          result = await run(prompt, caller.signal, runOptions);
        } finally {
          await cleanupSync?.();
        }
        return json(res, 200, {
          id: `chatcmpl-${result.id}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1_000),
          model: MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }],
          otter_thread_url: result.url,
        });
      }
      throw new GatewayError(404, 'not_found', 'Unknown API endpoint.');
    } catch (error) {
      if (error instanceof GatewayError) return json(res, error.status, { error: { code: error.code, message: error.message } });
      json(res, 500, { error: { code: 'internal_error', message: 'The gateway could not complete the request.' } });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url !== '/worker' || !hostMatches(req) || req.headers.origin !== workerOrigin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wsServer.handleUpgrade(req, socket, head, attach);
  });

  return {
    listen: port => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, LOOPBACK, () => {
        server.off('error', reject);
        if (jobsDir) {
          try {
            jobs = createJobStore(jobsDir, {
              ...storeOptions,
              onQuarantine: name => onLog('WARN', `Unreadable job record ${name} was moved aside as ${name}.quarantine.`),
              onLaneReleased: () => queueMicrotask(pump),
            });
            maintenance = setInterval(() => {
              if (storeFailed) return;
              try { jobs.maintain(); } catch { reportStoreError(); }
            }, 60_000).unref();
            recoveryTimer = setInterval(recoverDue, recoveryTickMs).unref();
          } catch { reportStoreError(); }
        }
        resolve(server.address());
      });
    }),
    close() {
      if (!closePromise) {
        closing = true;
        clearInterval(maintenance);
        clearInterval(recoveryTimer);
        clearTimeout(deferredPump);
        for (const activeJob of [...activeRuns.values()]) activeJob.finish(failure('browser_disconnected'));
        for (const read of [...pendingReads.values()]) read.finish(failure('browser_disconnected'));
        const socketsClosed = new Promise(resolve => {
          for (const socket of wsServer.clients) socket.terminate();
          wsServer.close();
          server.close(resolve);
          server.closeAllConnections();
        });
        closePromise = Promise.all([socketsClosed, ...dispatchTasks]);
      }
      return closePromise;
    },
  };
}
