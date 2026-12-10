import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createGateway } from '../src/gateway.mjs';
import { createJobStore, NAMESPACE_SOFT_CAP, RECOVERY_WINDOW_MS } from '../src/jobs.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const signal = () => new AbortController().signal;
const T0 = 1_800_000_000_000;
const urlA = 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111';
const urlB = 'https://otter.ai/otter-chat?threadUUID=22222222-2222-4222-8222-222222222222';
const queryUuid = '33333333-3333-4333-8333-333333333333';

function temporaryStore(t) {
  const root = resolve(tmpdir());
  const directory = mkdtempSync(join(root, 'otter2api-queue-test-'));
  t.after(() => {
    assert.equal(dirname(directory), root);
    assert.match(basename(directory), /^otter2api-queue-test-/);
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function clockStore(t, options = {}) {
  const clock = { value: T0 };
  const directory = temporaryStore(t);
  const open = () => createJobStore(directory, { now: () => clock.value, ...options });
  return { clock, directory, open, jobs: open() };
}

function submittedTimeout(jobs, run, url = urlA) {
  jobs.markSubmitted(run.job_id, queryUuid);
  jobs.linkThread(run.job_id, url);
  jobs.reportProgress(run.job_id, 'generating');
  return jobs.settleFailure(run.job_id, { code: 'otter_timeout', message: 'Timed out.' });
}

test('case A replay: a waiting follow-up runs before a newer topic once its conversation frees up', t => {
  const { jobs } = clockStore(t);
  const first = jobs.submit({ prompt: 'Cadence turn 1', conversation_key: 'antigravity:azs-p0-cadence-rev' }).job;
  const follow = jobs.submit({ prompt: 'Cadence turn 2', conversation_key: 'antigravity:azs-p0-cadence-rev' }).job;
  const run1 = jobs.takeNext();
  assert.equal(run1.job_id, first.job_id);
  const newer = jobs.submit({ prompt: 'Other topic', conversation_key: 'antigravity:ssj-client-t4-iter2-rev' }).job;
  // The newer topic may use a free slot right away...
  assert.equal(jobs.takeNext().job_id, newer.job_id);
  const later = jobs.submit({ prompt: 'Third topic', conversation_key: 'codex:yaplayer' }).job;
  jobs.complete(run1, { answer: 'Done 1', otter_thread_url: urlA });
  // ...but once turn 1 finished, turn 2 (submitted earlier) beats the even newer topic.
  const next = jobs.takeNext();
  assert.equal(next.job_id, follow.job_id);
  assert.equal(next.otter_thread_url, urlA);
  assert.equal(jobs.takeNext().job_id, later.job_id);
});

test('a namespace holding the soft cap yields to another agent, otherwise FIFO', async t => {
  const { jobs } = clockStore(t);
  const ids = [];
  for (let i = 0; i < NAMESPACE_SOFT_CAP + 1; i++) {
    ids.push(jobs.submit({ prompt: `AG ${i}`, conversation_key: `antigravity:topic-${i}` }).job.job_id);
  }
  const codex = jobs.submit({ prompt: 'Codex task', conversation_key: 'codex:panel' }).job;
  for (let i = 0; i < NAMESPACE_SOFT_CAP; i++) assert.equal(jobs.takeNext().job_id, ids[i]);
  const queuedAg = await jobs.status(ids[NAMESPACE_SOFT_CAP], 0, signal());
  const queuedCodex = await jobs.status(codex.job_id, 0, signal());
  assert.equal(queuedCodex.queue_position, 1, 'codex goes first while antigravity holds its cap');
  assert.equal(queuedAg.queue_position, 2);
  assert.equal(jobs.takeNext().job_id, codex.job_id);
  assert.equal(jobs.takeNext().job_id, ids[NAMESPACE_SOFT_CAP]);
});

test('anonymous jobs are independent and do not share one lane', t => {
  const { jobs } = clockStore(t);
  const a = jobs.submit({ prompt: 'Anon A' }).job;
  const b = jobs.submit({ prompt: 'Anon B' }).job;
  assert.equal(jobs.takeNext().job_id, a.job_id);
  assert.equal(jobs.takeNext().job_id, b.job_id);
});

test('a submitted timeout recovers the exact turn while the conversation stays blocked', async t => {
  const { jobs, clock } = clockStore(t);
  const key = 'codex:kiniro-g3-frontend';
  const first = jobs.submit({ prompt: 'Long review', conversation_key: key }).job;
  const follow = jobs.submit({ prompt: 'Follow-up', conversation_key: key }).job;
  const run = jobs.takeNext();
  assert.equal(submittedTimeout(jobs, run), 'recovering');

  const recovering = await jobs.status(first.job_id, 0, signal());
  assert.equal(recovering.status, 'running', 'clients that only know running keep polling');
  assert.equal(recovering.phase, 'recovering');
  assert.equal(recovering.recovering, true);
  assert.equal(recovering.last_observed_phase, 'generating');
  assert.equal(recovering.recovery.reason, 'otter_timeout');
  assert.equal(recovering.next_action, 'wait');
  assert.equal(recovering.error, undefined);
  assert.equal(jobs.recoveringCount(), 1);

  // Case B: the follow-up must not be sent into the chat Otter is still writing.
  assert.equal(jobs.takeNext(), null);
  const blocked = await jobs.status(follow.job_id, 0, signal());
  assert.equal(blocked.blocked_by_conversation, true);
  assert.equal(blocked.blocking_job_id, first.job_id);

  assert.deepEqual(jobs.dueRecoveries(2), [], 'first check waits for the backoff');
  clock.value += 30_000;
  assert.deepEqual(jobs.dueRecoveries(2), [{ job_id: first.job_id, otter_thread_url: urlA, query_message_uuid: queryUuid }]);
  jobs.rescheduleRecovery(first.job_id);
  assert.equal((await jobs.status(first.job_id, 0, signal())).recovery.checks, 1);
  assert.deepEqual(jobs.dueRecoveries(2), []);

  assert.equal(jobs.completeRecovery(first.job_id, { answer: 'Late answer', otter_thread_url: urlB }), false, 'wrong chat is refused');
  assert.equal(jobs.completeRecovery(first.job_id, { answer: 'Late answer', otter_thread_url: urlA }), true);
  const done = await jobs.status(first.job_id, 0, signal());
  assert.equal(done.status, 'ready_for_review');
  assert.equal(done.recovered, true);
  assert.equal(done.result.answer, 'Late answer');
  assert.equal(done.phase, 'completed');
  assert.equal(done.next_action, 'review');

  const next = jobs.takeNext();
  assert.equal(next.job_id, follow.job_id);
  assert.equal(next.otter_thread_url, urlA);
});

test('turns without a message id, unsent turns, and non-timeout errors still fail', async t => {
  const { jobs } = clockStore(t);
  jobs.submit({ prompt: 'No uuid' });
  const run = jobs.takeNext();
  jobs.markSubmitted(run.job_id);
  jobs.linkThread(run.job_id, urlA);
  assert.equal(jobs.settleFailure(run.job_id, { code: 'otter_timeout', message: 'x' }), 'failed');
  assert.equal((await jobs.status(run.job_id, 0, signal())).next_action, 'fetch_thread');

  jobs.submit({ prompt: 'Never sent' });
  const unsent = jobs.takeNext();
  assert.equal(jobs.settleFailure(unsent.job_id, { code: 'otter_unavailable', message: 'x' }), 'failed');
  const unsentStatus = await jobs.status(unsent.job_id, 0, signal());
  assert.equal(unsentStatus.submitted, false);
  assert.equal(unsentStatus.next_action, 'resubmit_safe');

  jobs.submit({ prompt: 'Remote error' });
  const remote = jobs.takeNext();
  jobs.markSubmitted(remote.job_id, queryUuid);
  jobs.linkThread(remote.job_id, urlB);
  assert.equal(jobs.settleFailure(remote.job_id, { code: 'otter_remote_error', message: 'x' }), 'failed');

  jobs.submit({ prompt: 'Recovery disabled' });
  const legacy = jobs.takeNext();
  jobs.markSubmitted(legacy.job_id, queryUuid);
  jobs.linkThread(legacy.job_id, urlA);
  assert.equal(jobs.settleFailure(legacy.job_id, { code: 'otter_timeout', message: 'x' }, { recover: false }), 'failed');

  jobs.submit({ prompt: 'Partial upload' });
  const partial = jobs.takeNext();
  jobs.settleFailure(partial.job_id, { code: 'otter_upload_failed', message: 'x', reason: 'upload_partial_limit' });
  const partialStatus = await jobs.status(partial.job_id, 0, signal());
  assert.equal(partialStatus.error.reason, 'upload_partial_limit');
  assert.equal(partialStatus.next_action, 'rotate_chat');
});

test('recovery gives up at its deadline with the original error code', async t => {
  const { jobs, clock } = clockStore(t);
  const job = jobs.submit({ prompt: 'Lost turn', conversation_key: 'codex:lost' }).job;
  submittedTimeout(jobs, jobs.takeNext());
  clock.value += RECOVERY_WINDOW_MS;
  jobs.maintain();
  const failed = await jobs.status(job.job_id, 0, signal());
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'otter_timeout');
  assert.match(failed.error.message, /Automatic recovery found no completed answer/);
  assert.equal(failed.next_action, 'fetch_thread');
});

test('restart turns interrupted submitted runs into recovery and keeps the rest outcome_unknown', async t => {
  const { jobs, open } = clockStore(t);
  const sent = jobs.submit({ prompt: 'Sent before restart', conversation_key: 'codex:a' }).job;
  const unsent = jobs.submit({ prompt: 'Not sent before restart', conversation_key: 'codex:b' }).job;
  const runSent = jobs.takeNext();
  jobs.markSubmitted(runSent.job_id, queryUuid);
  jobs.linkThread(runSent.job_id, urlA);
  jobs.takeNext();

  const reopened = open();
  const recovered = await reopened.status(sent.job_id, 0, signal());
  assert.equal(recovered.phase, 'recovering');
  assert.equal(recovered.recovery.reason, 'outcome_unknown');
  const failed = await reopened.status(unsent.job_id, 0, signal());
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'outcome_unknown');

  const again = open();
  assert.equal((await again.status(sent.job_id, 0, signal())).phase, 'recovering', 'recovery survives another restart');
});

test('a busy chat requeues the unsent turn at the head of its conversation', async t => {
  const { jobs, clock } = clockStore(t);
  const key = 'antigravity:busy';
  const head = jobs.submit({ prompt: 'Head', conversation_key: key }).job;
  const follow = jobs.submit({ prompt: 'Behind', conversation_key: key }).job;
  const other = jobs.submit({ prompt: 'Other lane', conversation_key: 'antigravity:other' }).job;
  const run = jobs.takeNext();
  assert.equal(jobs.settleFailure(run.job_id, { code: 'otter_thread_busy', message: 'busy' }), 'requeued');
  const waiting = await jobs.status(head.job_id, 0, signal());
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.requeues, 1);
  assert.ok(waiting.not_before);
  assert.equal(jobs.takeNext().job_id, other.job_id, 'the deferred head does not let its follow-up jump ahead');
  assert.equal(jobs.takeNext(), null);
  assert.equal((await jobs.status(follow.job_id, 0, signal())).blocking_job_id, head.job_id);
  assert.ok(jobs.nextDispatchDelay() > 0);

  clock.value += 60_000;
  const retried = jobs.takeNext();
  assert.equal(retried.job_id, head.job_id);
  assert.equal(retried.prompt, 'Head', 'the prompt is kept for the retry');
  for (let i = 1; i < 5; i++) {
    assert.equal(jobs.settleFailure(head.job_id, { code: 'otter_thread_busy', message: 'busy' }), 'requeued');
    clock.value += 60_000;
    assert.equal(jobs.takeNext().job_id, head.job_id);
  }
  assert.equal(jobs.settleFailure(head.job_id, { code: 'otter_thread_busy', message: 'busy' }), 'failed', 'retries are bounded');
});

test('an unreadable record is quarantined instead of stopping the queue', t => {
  const directory = temporaryStore(t);
  const bad = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(join(directory, `${bad}.json`), JSON.stringify({ version: 1, job_id: bad, status: 'from_the_future' }));
  const quarantined = [];
  const jobs = createJobStore(directory, { onQuarantine: name => quarantined.push(name) });
  assert.equal(jobs.quarantinedCount(), 1);
  assert.deepEqual(quarantined, [`${bad}.json`]);
  assert.ok(readdirSync(directory).includes(`${bad}.json.quarantine`));
  assert.ok(jobs.submit({ prompt: 'Still works' }).created);
});

test('a saved chat that did not render is retried after 20 s instead of failing as empty', async t => {
  const { jobs, clock } = clockStore(t);
  const job = jobs.submit({ prompt: 'Turn 2', conversation_key: 'logicc:otter2api-queue' }).job;
  const run = jobs.takeNext();
  assert.equal(jobs.settleFailure(run.job_id, { code: 'otter_thread_unavailable', message: 'x', reason: 'thread_not_rendered' }), 'requeued');
  assert.equal(jobs.takeNext(), null);
  clock.value += 20_000;
  assert.equal(jobs.takeNext().job_id, job.job_id);
  assert.equal(jobs.settleFailure(job.job_id, { code: 'otter_thread_unavailable', message: 'x' }), 'failed', 'other causes still fail');
});

test('an identical turn resubmitted while the first copy is pending is deduplicated', t => {
  const { jobs } = clockStore(t);
  const first = jobs.submit({ prompt: 'Same turn', conversation_key: 'codex:dup' });
  const again = jobs.submit({ prompt: 'Same turn', conversation_key: 'codex:dup' });
  assert.equal(again.created, false);
  assert.equal(again.job.deduplicated, true);
  assert.equal(again.job.job_id, first.job.job_id);
  assert.ok(jobs.submit({ prompt: 'Same turn', conversation_key: 'codex:other' }).created, 'other conversations are unaffected');
  const run = jobs.takeNext();
  jobs.complete(run, { answer: 'ok', otter_thread_url: urlA });
  assert.ok(jobs.submit({ prompt: 'Same turn', conversation_key: 'codex:dup' }).created, 'a finished turn can be asked again');
});

test('a deduplicated second request_id still maps to the same job after it finishes and after restart', t => {
  const { jobs, open } = clockStore(t);
  const first = jobs.submit({ prompt: 'P', conversation_key: 'codex:alias', request_id: 'r1' }).job;
  const second = jobs.submit({ prompt: 'P', conversation_key: 'codex:alias', request_id: 'r2' });
  assert.equal(second.job.job_id, first.job_id);
  const run = jobs.takeNext();
  jobs.complete(run, { answer: 'ok', otter_thread_url: urlA });
  const retry = jobs.submit({ prompt: 'P', conversation_key: 'codex:alias', request_id: 'r2' });
  assert.equal(retry.created, false);
  assert.equal(retry.job.job_id, first.job_id);
  const reopened = open();
  assert.equal(reopened.submit({ prompt: 'P', conversation_key: 'codex:alias', request_id: 'r2' }).job.job_id, first.job_id);
});

test('ambiguous failures are never reported as safe to resubmit', async t => {
  const { jobs } = clockStore(t);
  for (const code of ['browser_disconnected', 'outcome_unknown', 'otter_answer']) {
    const job = jobs.submit({ prompt: `Ambiguous ${code}` }).job;
    jobs.takeNext();
    jobs.settleFailure(job.job_id, { code, message: 'x' });
    const state = await jobs.status(job.job_id, 0, signal());
    assert.equal(state.submitted, undefined, code);
    assert.equal(state.next_action, 'check_history', code);
  }
});

test('ending a recovery from maintenance releases the conversation and wakes the dispatcher', async t => {
  const released = [];
  const { jobs, clock } = clockStore(t, { onLaneReleased: key => released.push(key) });
  const key = 'codex:wake';
  jobs.submit({ prompt: 'A', conversation_key: key });
  const follow = jobs.submit({ prompt: 'B', conversation_key: key }).job;
  submittedTimeout(jobs, jobs.takeNext());
  // 61 minutes later the follow-up has waited longer than the queue TTL, but only behind its own turn.
  clock.value += 61 * 60_000;
  jobs.maintain();
  assert.deepEqual(released, [key]);
  const state = await jobs.status(follow.job_id, 0, signal());
  assert.equal(state.status, 'queued', 'a turn blocked by its own conversation does not expire');
  assert.equal(jobs.takeNext().job_id, follow.job_id);
});

test('a record from a newer version keeps its request_id as a terminal outcome', async t => {
  const directory = temporaryStore(t);
  const id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  writeFileSync(join(directory, `${id}.json`), JSON.stringify({
    version: 2, job_id: id, order: 7, created_ms: T0, updated_ms: T0, fingerprint: sha('Future'),
    conversation_key: 'codex:future', request_id: 'future-1', status: 'running', future_field: true, prompt: 'Future',
  }));
  const jobs = createJobStore(directory, { now: () => T0 + 1 });
  assert.equal(jobs.quarantinedCount(), 1);
  assert.ok(readdirSync(directory).includes(`${id}.json.quarantine`));
  const state = await jobs.status(id, 0, signal());
  assert.equal(state.status, 'failed');
  assert.equal(state.error.code, 'outcome_unknown');
  const retry = jobs.submit({ prompt: 'Future', conversation_key: 'codex:future', request_id: 'future-1' });
  assert.equal(retry.created, false);
  assert.equal(retry.job.job_id, id);
  assert.ok(jobs.submit({ prompt: 'New' }).job.queue_position >= 1);
});

test('POST /v1/jobs/:id/cancel cancels queued and recovering jobs and releases the lane', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-cancel-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir, recoveryTickMs: 500 });
  const browser = await api.connect();
  const key = 'codex:cancel-lane';
  const first = await api.submit({ prompt: 'Turn 1', conversation_key: key });
  const second = await api.submit({ prompt: 'Turn 2', conversation_key: key });
  const run = await browser.next('run');
  browser.send({ type: 'submitted', id: run.id, query_message_uuid: queryUuid });
  browser.send({ type: 'thread', id: run.id, thread_url: urlA });
  await waitFor(async () => (await api.status(first.job_id)).otter_thread_url === urlA);
  browser.send({ type: 'error', id: run.id, code: 'otter_timeout' });
  await waitFor(async () => (await api.status(first.job_id)).phase === 'recovering');

  // Cancel the queued follower first, then cancel the recovering head.
  const c2 = await fetch(`${api.base}/v1/jobs/${second.job_id}/cancel`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiToken}` },
  });
  assert.equal(c2.status, 200);
  const b2 = await c2.json();
  assert.equal(b2.status, 'failed');
  assert.equal(b2.submitted, false);
  assert.equal(b2.next_action, 'resubmit_safe');

  const c1 = await fetch(`${api.base}/v1/jobs/${first.job_id}/cancel`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiToken}` },
  });
  assert.equal(c1.status, 200);
  const b1 = await c1.json();
  assert.equal(b1.status, 'failed');
  assert.equal(b1.error.code, 'client_cancelled');
  assert.equal(b1.next_action, 'fetch_thread');

  const again = await fetch(`${api.base}/v1/jobs/${first.job_id}/cancel`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiToken}` },
  });
  assert.equal(again.status, 409);
});

test('an uncertain failure holds the next turn of its conversation for two minutes', async t => {
  const { jobs, clock } = clockStore(t);
  const key = 'codex:hold';
  jobs.submit({ prompt: 'Sent without id', conversation_key: key });
  const follow = jobs.submit({ prompt: 'Next', conversation_key: key }).job;
  const run = jobs.takeNext();
  jobs.markSubmitted(run.job_id);
  jobs.linkThread(run.job_id, urlA);
  assert.equal(jobs.settleFailure(run.job_id, { code: 'otter_timeout', message: 'x' }), 'failed');
  assert.equal(jobs.takeNext(), null, 'Otter may still be writing into the chat');
  assert.ok((await jobs.status(follow.job_id, 0, signal())).not_before);
  clock.value += 120_000;
  assert.equal(jobs.takeNext().job_id, follow.job_id);

  const other = 'codex:no-hold';
  jobs.submit({ prompt: 'Unsent', conversation_key: other });
  const after = jobs.submit({ prompt: 'After unsent', conversation_key: other }).job;
  const unsent = jobs.takeNext();
  jobs.settleFailure(unsent.job_id, { code: 'otter_unavailable', message: 'x' });
  assert.equal(jobs.takeNext().job_id, after.job_id, 'a provably unsent failure frees the conversation at once');
});

test('an expired conversation head hands a fresh queue clock to the next turn', async t => {
  const { jobs, clock } = clockStore(t);
  const key = 'codex:cascade';
  const ids = ['T1', 'T2', 'T3'].map(prompt => jobs.submit({ prompt, conversation_key: key }).job.job_id);
  clock.value += 61 * 60_000;
  jobs.maintain();
  assert.equal((await jobs.status(ids[0], 0, signal())).error.code, 'queue_expired');
  clock.value += 60_000;
  jobs.maintain();
  assert.equal((await jobs.status(ids[1], 0, signal())).status, 'queued', 'the next turn is not expired a minute later');
  assert.equal(jobs.takeNext().job_id, ids[1]);
});

test('a conversation is bound to a chat only after a message was sent into it', t => {
  const { jobs, directory } = clockStore(t);
  const key = 'codex:bind';
  const mapping = join(directory, 'conversations', 'work', `${sha(key)}.json`);
  jobs.submit({ prompt: 'Opened but failed', conversation_key: key });
  const failedRun = jobs.takeNext();
  jobs.linkThread(failedRun.job_id, urlA);
  jobs.settleFailure(failedRun.job_id, { code: 'otter_interface', message: 'x' });
  assert.equal(existsSync(mapping), false, 'an unused chat is not remembered');

  jobs.submit({ prompt: 'Sent', conversation_key: key });
  const run = jobs.takeNext();
  assert.equal(run.otter_thread_url, undefined);
  jobs.linkThread(run.job_id, urlB);
  assert.equal(existsSync(mapping), false);
  jobs.markSubmitted(run.job_id, queryUuid);
  assert.equal(existsSync(mapping), true);
});

test('thread reads of attachment jobs use the hash of the prompt text, not the fingerprint', t => {
  const { jobs } = clockStore(t);
  const attachments = [{ id: 'f0', name: 'a.png', mime: 'image/png', size: 3, sha256: sha('png'), stored_name: 'f0.png' }];
  const job = jobs.submit({ prompt: 'Look at this', attachments }).job;
  assert.equal(jobs.lookupForThreadRead(job.job_id).prompt_sha256, sha('Look at this'));
});

// --- Gateway integration -------------------------------------------------------------------

const apiToken = 'test-only-API';
const workerToken = 'test-only-worker';
const workerOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

async function startGateway(t, options) {
  const gateway = createGateway({ apiToken, workerToken, workerOrigin, ...options });
  const address = await gateway.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${apiToken}` };
  t.after(() => gateway.close());
  return {
    gateway,
    base,
    headers,
    submit: body => fetch(`${base}/v1/jobs`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(response => response.json()),
    status: (id, waitMs) => fetch(`${base}/v1/jobs/${id}${waitMs ? `?wait_ms=${waitMs}` : ''}`, { headers }).then(r => r.json()),
    health: () => fetch(`${base}/health`, { headers }).then(r => r.json()),
    async connect() {
      const worker = new WebSocket(`${base.replace('http:', 'ws:')}/worker`, { origin: workerOrigin });
      await once(worker, 'open');
      const inbound = [];
      const ready = once(worker, 'message');
      worker.send(JSON.stringify({
        type: 'hello', token: workerToken, supports_threads: true, supports_progress: true, supports_work: true,
        supports_concurrent_reads: true, supports_files: true, max_concurrency: 4, max_timeout_ms: 900_000,
      }));
      assert.equal(JSON.parse((await ready)[0]).type, 'ready');
      worker.on('message', payload => inbound.push(JSON.parse(payload)));
      const next = async (type, from = 0, timeout = 3_000) => {
        const deadline = Date.now() + timeout;
        for (;;) {
          const found = inbound.slice(from).find(message => message.type === type);
          if (found) return found;
          assert.ok(Date.now() < deadline, `expected a ${type} command`);
          await new Promise(r => setTimeout(r, 10));
        }
      };
      return { worker, inbound, next, send: message => worker.send(JSON.stringify(message)) };
    },
  };
}

async function waitFor(check, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, 'condition not reached in time');
    await new Promise(r => setTimeout(r, 20));
  }
}

test('gateway recovers a submitted timeout by message id and only then runs the next turn', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-recovery-gw-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const logs = [];
  const api = await startGateway(t, {
    jobsDir, recoveryTickMs: 20, onLog: (level, message) => logs.push(message),
    storeOptions: { recoveryBackoffMs: [40, 40], recoveryRetryMs: 40 },
  });
  const browser = await api.connect();
  const key = 'codex:recovery';
  const first = await api.submit({ prompt: 'Big review', conversation_key: key });
  const follow = await api.submit({ prompt: 'Next turn', conversation_key: key });
  const run = await browser.next('run');
  browser.send({ type: 'submitted', id: run.id, query_message_uuid: queryUuid });
  browser.send({ type: 'thread', id: run.id, thread_url: urlA });
  browser.send({ type: 'progress', id: run.id, phase: 'generating' });
  await waitFor(async () => (await api.status(first.job_id)).otter_thread_url === urlA);
  browser.send({ type: 'error', id: run.id, code: 'otter_timeout' });

  const recovering = await waitFor(async () => {
    const state = await api.status(first.job_id);
    return state.phase === 'recovering' && state;
  });
  assert.equal(recovering.status, 'running');
  assert.equal((await api.health()).recovering_jobs, 1);
  assert.equal(browser.inbound.filter(m => m.type === 'run').length, 1, 'the next turn waits');

  // First read: Otter is still generating.
  const read1 = await browser.next('fetch_thread');
  assert.equal(read1.thread_url, urlA);
  assert.equal(read1.query_message_uuid, queryUuid);
  assert.equal(read1.prompt_sha256, undefined, 'recovery matches by exact message id only');
  browser.send({ type: 'error', id: read1.id, code: 'otter_thread_generating' });
  const read2 = await browser.next('fetch_thread', browser.inbound.indexOf(read1) + 1);
  browser.send({ type: 'result', id: read2.id, text: 'Recovered answer', thread_url: urlA, matched_turn: true });

  const done = await api.status(first.job_id, 2_000);
  assert.equal(done.status, 'ready_for_review');
  assert.equal(done.recovered, true);
  assert.equal(done.result.answer, 'Recovered answer');
  assert.ok(logs.some(line => /recovered from the Otter chat/.test(line)));

  const runs = await waitFor(() => {
    const list = browser.inbound.filter(m => m.type === 'run');
    return list.length === 2 && list;
  });
  assert.match(runs[1].prompt, /Next turn/);
  assert.equal(runs[1].thread_url, urlA);
  assert.equal((await api.status(follow.job_id)).status, 'running');
});

test('an answer captured for a different message id is never returned; the turn is recovered by its own id', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-uuid-mismatch-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const logs = [];
  const api = await startGateway(t, {
    jobsDir, recoveryTickMs: 20, onLog: (level, message) => logs.push(message),
    storeOptions: { recoveryBackoffMs: [40, 40], recoveryRetryMs: 40 },
  });
  const browser = await api.connect();
  const job = await api.submit({ prompt: 'Mismatch turn', conversation_key: 'codex:mismatch' });
  const run = await browser.next('run');
  browser.send({ type: 'submitted', id: run.id, query_message_uuid: queryUuid });
  browser.send({ type: 'thread', id: run.id, thread_url: urlA });
  await waitFor(async () => (await api.status(job.job_id)).otter_thread_url === urlA);
  browser.send({ type: 'result', id: run.id, text: 'Answer of another turn', thread_url: urlA, query_message_uuid: '44444444-4444-4444-8444-444444444444' });

  const recovering = await waitFor(async () => {
    const state = await api.status(job.job_id);
    return state.phase === 'recovering' && state;
  });
  assert.equal(recovering.status, 'running');
  assert.ok(logs.some(line => /recovering the turn by its message id/.test(line)));
  const read = await browser.next('fetch_thread');
  assert.equal(read.query_message_uuid, queryUuid);
  browser.send({ type: 'result', id: read.id, text: 'Own answer', thread_url: urlA, matched_turn: true });
  const done = await api.status(job.job_id, 2_000);
  assert.equal(done.status, 'ready_for_review');
  assert.equal(done.recovered, true);
  assert.equal(done.result.answer, 'Own answer');
});

test('graceful shutdown leaves a submitted run for recovery after restart', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-recovery-close-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir });
  const browser = await api.connect();
  const job = await api.submit({ prompt: 'In flight', conversation_key: 'codex:close' });
  const run = await browser.next('run');
  browser.send({ type: 'submitted', id: run.id, query_message_uuid: queryUuid });
  browser.send({ type: 'thread', id: run.id, thread_url: urlA });
  await waitFor(async () => (await api.status(job.job_id)).otter_thread_url === urlA);
  await api.gateway.close();

  const restarted = await startGateway(t, { jobsDir });
  const state = await restarted.status(job.job_id);
  assert.equal(state.status, 'running');
  assert.equal(state.phase, 'recovering');
  assert.equal(state.recovery.reason, 'outcome_unknown');
});

test('a manual otter_fetch_thread that matches the turn settles a recovering job', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-recovery-manual-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir, storeOptions: { recoveryBackoffMs: [60_000] } });
  const browser = await api.connect();
  const job = await api.submit({ prompt: 'Manual read', conversation_key: 'codex:manual' });
  const run = await browser.next('run');
  browser.send({ type: 'submitted', id: run.id, query_message_uuid: queryUuid });
  browser.send({ type: 'thread', id: run.id, thread_url: urlA });
  await waitFor(async () => (await api.status(job.job_id)).otter_thread_url === urlA);
  browser.send({ type: 'error', id: run.id, code: 'otter_idle_timeout' });
  await waitFor(async () => (await api.status(job.job_id)).phase === 'recovering');

  const reading = fetch(`${api.base}/v1/thread?job_id=${job.job_id}`, { headers: api.headers });
  const read = await browser.next('fetch_thread');
  assert.equal(read.query_message_uuid, queryUuid);
  assert.equal(read.prompt_sha256, undefined, 'a recovering turn is never matched by prompt hash');
  browser.send({ type: 'result', id: read.id, text: 'Manual answer', thread_url: urlA, matched_turn: true });
  const body = await (await reading).json();
  assert.equal(body.scope, 'matched_job_turn');
  assert.equal(body.matches_job, true);
  const done = await api.status(job.job_id);
  assert.equal(done.status, 'ready_for_review');
  assert.equal(done.recovered, true);
});

test('repeated pre-send browser failures pause dispatch, run one probe, and resume on success', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-breaker-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const logs = [];
  const api = await startGateway(t, { jobsDir, breakerPausesMs: [300, 300], onLog: (level, message) => logs.push(message) });
  const browser = await api.connect();
  const jobs = [];
  for (let i = 1; i <= 4; i++) jobs.push(await api.submit({ prompt: `Breaker job ${i}` }));
  const runs = () => browser.inbound.filter(m => m.type === 'run');
  await waitFor(() => runs().length === 4);
  const byPrompt = text => runs().find(r => r.prompt.includes(text));
  for (const i of [1, 2, 3]) browser.send({ type: 'error', id: byPrompt(`Breaker job ${i}`).id, code: 'otter_work_unavailable', sent: false });
  await waitFor(async () => (await api.status(jobs[2].job_id)).status === 'queued');
  // Without the browser's proof that Send was not clicked, a failure is never resent automatically.
  browser.send({ type: 'error', id: byPrompt('Breaker job 4').id, code: 'otter_work_unavailable' });
  await waitFor(async () => (await api.status(jobs[3].job_id)).status === 'failed');
  for (const i of [0, 1]) {
    const early = await api.status(jobs[i].job_id);
    assert.equal(early.status, 'queued', 'unsent failures before the pause are retried automatically');
    assert.ok(Date.parse(early.not_before) - Date.now() > 20_000);
  }
  const third = await api.status(jobs[2].job_id);
  assert.equal(third.status, 'queued', 'the job that tripped the pause waits instead of failing');
  assert.equal(third.requeues, 1);
  const health = await api.health();
  assert.equal(health.dispatch_paused, true);
  assert.equal(health.pause_reason, 'otter_work_unavailable');
  jobs.push(await api.submit({ prompt: 'Breaker job 5' }));
  await new Promise(r => setTimeout(r, 50));
  assert.equal(runs().length, 4, 'nothing is dispatched while paused');
  assert.ok(logs.some(line => /Dispatch paused/.test(line)));

  await waitFor(() => runs().length === 5, 3_000);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(runs().length, 5, 'exactly one probe runs after the pause');
  const probe = runs()[4];
  browser.send({ type: 'submitted', id: probe.id, query_message_uuid: queryUuid });
  await waitFor(() => runs().length === 6, 3_000);
  assert.equal((await api.status(jobs[2].job_id)).status, 'running');
  assert.equal((await api.health()).dispatch_paused, undefined);
  browser.send({ type: 'result', id: probe.id, text: 'Probe answer', thread_url: urlA });
});

test('one job failing repeatedly does not pause dispatch for everyone', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-breaker-same-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir, breakerPausesMs: [300], storeOptions: { autoRetryMs: 30 } });
  const browser = await api.connect();
  const job = await api.submit({ prompt: 'Own broken chat' });
  let from = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const run = await browser.next('run', from);
    from = browser.inbound.indexOf(run) + 1;
    browser.send({ type: 'error', id: run.id, code: 'otter_work_unavailable', sent: false });
    await waitFor(async () => (await api.status(job.job_id)).status !== 'running');
    assert.equal((await api.health()).dispatch_paused, undefined, `attempt ${attempt}`);
  }
  const failed = await api.status(job.job_id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.next_action, 'resubmit_safe');
});

test('a probe that ends without evidence about the session hands the probe to the next job', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-breaker-probe-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir, breakerPausesMs: [300, 300], storeOptions: { autoRetryMs: 5_000 } });
  const browser = await api.connect();
  const jobs = [];
  for (let i = 1; i <= 3; i++) jobs.push(await api.submit({ prompt: `Probe job ${i}` }));
  const runs = () => browser.inbound.filter(m => m.type === 'run');
  await waitFor(() => runs().length === 3);
  for (const run of runs()) browser.send({ type: 'error', id: run.id, code: 'otter_work_unavailable', sent: false });
  await waitFor(async () => (await api.health()).dispatch_paused === true);
  jobs.push(await api.submit({ prompt: 'Probe job 4' }));
  await waitFor(() => runs().length === 4, 3_000);
  const firstProbe = runs()[3];
  assert.match(firstProbe.prompt, /Probe job 4/);
  browser.send({ type: 'error', id: firstProbe.id, code: 'browser_busy', sent: false });
  await waitFor(async () => (await api.status(jobs[3].job_id)).status === 'queued');
  assert.equal((await api.health()).dispatch_paused, true, 'browser_busy says nothing about the Otter session');
  await waitFor(() => runs().length === 5, 3_000);
  const secondProbe = runs()[4];
  assert.match(secondProbe.prompt, /Probe job 3/);
  browser.send({ type: 'submitted', id: secondProbe.id, query_message_uuid: queryUuid });
  await waitFor(async () => (await api.health()).dispatch_paused === undefined);
  browser.send({ type: 'result', id: secondProbe.id, text: 'Probe answer', thread_url: urlA });
});

test('a transient error with browser-confirmed sent:false is retried twice, then fails as safe to resubmit', async t => {
  const { jobs, clock } = clockStore(t);
  const job = jobs.submit({ prompt: 'Retry me', conversation_key: 'codex:retry' }).job;
  for (let attempt = 1; attempt <= 2; attempt++) {
    jobs.takeNext();
    assert.equal(jobs.settleFailure(job.job_id, { code: 'otter_unavailable', message: 'x', sent: false }), 'requeued', `attempt ${attempt}`);
    assert.equal(jobs.takeNext(), null, 'the retry waits 30 s');
    clock.value += 30_000;
  }
  jobs.takeNext();
  assert.equal(jobs.settleFailure(job.job_id, { code: 'otter_unavailable', message: 'x', sent: false }), 'failed');
  const state = await jobs.status(job.job_id, 0, signal());
  assert.equal(state.submitted, false);
  assert.equal(state.error.sent, false);
  assert.equal(state.next_action, 'resubmit_safe');

  const unconfirmed = jobs.submit({ prompt: 'No proof', conversation_key: 'codex:noproof' }).job;
  jobs.takeNext();
  assert.equal(jobs.settleFailure(unconfirmed.job_id, { code: 'otter_unavailable', message: 'x' }), 'failed', 'no proof from the browser, no automatic resend');
});

test('the gateway carries sent:false from the browser into an automatic retry', { timeout: 10_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-sent-flag-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const api = await startGateway(t, { jobsDir });
  const browser = await api.connect();
  const job = await api.submit({ prompt: 'Flaky VPN', conversation_key: 'codex:vpn' });
  const run = await browser.next('run');
  browser.send({ type: 'error', id: run.id, code: 'otter_network_error', reason: 'chrome_error_page', sent: false });
  const state = await waitFor(async () => {
    const current = await api.status(job.job_id);
    return current.status === 'queued' && current;
  });
  assert.equal(state.requeues, 1);
  assert.ok(state.not_before);
});
