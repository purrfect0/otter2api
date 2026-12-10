import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createGateway } from '../src/gateway.mjs';
import { createJobStore } from '../src/jobs.mjs';

const apiToken = 'test-only-API';
const workerToken = 'test-only-worker';
const workerOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const input = {
  model: 'otter',
  messages: [{ role: 'user', content: 'Quote the first line.' }],
  context: 'Line 1: alpha',
};

async function start(t, options = {}) {
  const gateway = createGateway({ apiToken, workerToken, workerOrigin, ...options });
  const address = await gateway.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => gateway.close());
  const headers = { Authorization: `Bearer ${apiToken}` };
  return {
    base,
    headers,
    close: gateway.close,
    complete: (body = input) => fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    submit: (body) => fetch(`${base}/v1/jobs`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    status: async (id, waitMs) => {
      const response = await fetch(`${base}/v1/jobs/${id}${waitMs ? `?wait_ms=${waitMs}` : ''}`, { headers });
      assert.equal(response.status, 200);
      return response.json();
    },
    connect: (origin = workerOrigin) => new WebSocket(`${base.replace('http:', 'ws:')}/worker`, { origin }),
  };
}

async function connectWorker(gateway, supportsThreads = false, supportsProgress = false, supportsWork = true) {
  const worker = gateway.connect();
  await once(worker, 'open');
  const response = once(worker, 'message');
  worker.send(JSON.stringify({
    type: 'hello',
    token: workerToken,
    supports_threads: supportsThreads,
    supports_progress: supportsProgress,
    supports_work: supportsWork,
    ...(supportsProgress ? { max_timeout_ms: 900_000 } : {}),
  }));
  assert.equal(JSON.parse((await response)[0]).type, 'ready');
  return worker;
}

test('modern workers report progress and read a timed-out chat without dispatching a new prompt', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-fetch-thread-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir });
  const worker = await connectWorker(gateway, true, true);
  const waiting = once(worker, 'message');
  const accepted = await gateway.submit({ prompt: 'Review these sources.' });
  const { job_id } = await accepted.json();
  const run = JSON.parse((await waiting)[0]);
  assert.equal(run.timeout_ms, 900_000);
  const qUuid = '11111111-2222-4333-8444-555555555555';
  const thread_uuid = 'fb271fd5-01ad-4af7-b685-323508540969';
  const url = `https://otter.ai/otter-chat?threadUUID=${thread_uuid}`;
  const post = (type, fields) => worker.send(JSON.stringify({ type, id: run.id, ...fields }));
  const pong = once(worker, 'message');
  post('submitted', { query_message_uuid: qUuid });
  post('thread', { thread_url: url });
  post('progress', { phase: 'generating' });
  post('progress', { phase: 'not_a_phase' });
  post('ping', {});
  await pong;
  const running = await gateway.status(job_id);
  assert.equal(running.status, 'running');
  assert.equal(running.submitted, true);
  assert.equal(running.query_message_uuid, qUuid);
  assert.equal(running.phase, 'generating');
  assert.ok(running.last_progress_at);
  post('progress', { phase: 'final_check' });
  post('error', { code: 'otter_timeout' });
  const failed = await gateway.status(job_id, 1000);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.submitted, true);
  assert.equal(failed.phase, 'final_check');
  assert.match(failed.error.message, /otter_fetch_thread/);

  const read = query => fetch(`${gateway.base}/v1/thread?${query}`, { headers: gateway.headers });
  assert.equal((await read(`job_id=${job_id}&thread_uuid=${thread_uuid}`)).status, 400);
  for (const query of [`job_id=${job_id}`, `thread_uuid=${thread_uuid}`]) {
    const awaitingRead = once(worker, 'message');
    const response = read(query);
    const command = JSON.parse((await awaitingRead)[0]);
    assert.equal(command.type, 'fetch_thread');
    assert.equal(command.prompt, undefined);
    assert.equal(command.thread_url, url);
    if (query.startsWith('job_id=')) {
      assert.equal(command.query_message_uuid, qUuid);
      assert.equal(command.prompt_sha256, undefined, 'a known message id is the only matching key');
    } else {
      assert.equal(command.query_message_uuid, undefined);
      assert.equal(command.prompt_sha256, undefined);
    }
    worker.send(JSON.stringify({
      type: 'result',
      id: command.id,
      text: 'Late answer.',
      thread_url: url,
      ...(query.startsWith('job_id=') ? { matched_turn: true } : {}),
    }));
    const body = await (await response).json();
    assert.equal(body.scope, query.startsWith('job_id=') ? 'matched_job_turn' : 'latest_in_thread');
    assert.equal(body.answer, 'Late answer.');
    assert.equal(body.otter_thread_url, url);
  }
  const awaitingEmptyRead = once(worker, 'message');
  const emptyRead = read(`job_id=${job_id}`);
  const emptyCommand = JSON.parse((await awaitingEmptyRead)[0]);
  worker.send(JSON.stringify({ type: 'error', id: emptyCommand.id, code: 'otter_thread_empty' }));
  const emptyResponse = await emptyRead;
  assert.equal(emptyResponse.status, 409);
  assert.equal((await emptyResponse.json()).error.code, 'otter_thread_empty');
  assert.deepEqual(await gateway.status(job_id), failed);
});

test('a conversation key reuses one thread across restart and keeps other jobs separate', { timeout: 7_000 }, async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-conversation-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const otherThread = 'https://otter.ai/otter-chat?threadUUID=27201c11-2dd1-481f-a543-31591a649a1d';
  const key = 'codex:camera';
  const legacyDir = join(jobsDir, 'conversations');
  const legacyMapping = join(legacyDir, createHash('sha256').update(key).digest('hex') + '.json');
  await mkdir(legacyDir);
  await writeFile(legacyMapping, JSON.stringify(otherThread));

  async function dispatch(gateway, worker, inputData, expectedUrl, replyUrl) {
    const dispatched = once(worker, 'message');
    const response = await gateway.submit(inputData);
    assert.equal(response.status, 202);
    const queued = await response.json();
    const run = JSON.parse((await dispatched)[0]);
    assert.equal(run.type, 'run');
    assert.equal(run.thread_url, expectedUrl);
    assert.equal(run.mode, 'work');
    worker.send(JSON.stringify({ type: 'result', id: run.id, text: 'Only this turn.', thread_url: replyUrl }));
    return gateway.status(queued.job_id, 2000);
  }

  const gateway = await start(t, { jobsDir });
  const worker = await connectWorker(gateway, true);
  const first = await dispatch(gateway, worker, { prompt: 'First task', conversation_key: key, request_id: 'first-turn' }, undefined, thread);
  assert.equal(JSON.parse(await readFile(legacyMapping, 'utf8')), otherThread);
  assert.equal(first.status, 'ready_for_review');
  assert.equal(first.conversation_key, key);
  const conflict = await gateway.submit({ prompt: 'First task', conversation_key: 'antigravity:camera', request_id: 'first-turn' });
  assert.equal(conflict.status, 409);
  await gateway.close();

  const restarted = await start(t, { jobsDir });
  const reconnected = await connectWorker(restarted, true);
  const waitingForEmpty = once(reconnected, 'message');
  const emptyJob = await (await restarted.submit({ prompt: 'Check the old chat', conversation_key: key })).json();
  const emptyRun = JSON.parse((await waitingForEmpty)[0]);
  assert.equal(emptyRun.thread_url, thread);
  reconnected.send(JSON.stringify({ type: 'error', id: emptyRun.id, code: 'otter_thread_empty' }));
  const empty = await restarted.status(emptyJob.job_id, 2000);
  assert.equal(empty.status, 'failed');
  assert.equal(empty.error.code, 'otter_thread_empty');
  assert.equal(empty.otter_thread_url, thread);
  const second = await dispatch(restarted, reconnected, { prompt: 'Second task', conversation_key: key }, thread, thread);
  assert.notEqual(second.job_id, first.job_id);
  assert.equal(second.status, 'ready_for_review');
  assert.equal(second.otter_thread_url, thread);
  const wrong = await dispatch(restarted, reconnected, { prompt: 'Wrong thread', conversation_key: key }, thread, otherThread);
  assert.equal(wrong.error.code, 'otter_thread_url');
  assert.equal(wrong.otter_thread_url, thread);
  const separate = await dispatch(restarted, reconnected, { prompt: 'Other agent', conversation_key: 'antigravity:camera' }, undefined, otherThread);
  assert.equal(separate.status, 'ready_for_review');
  assert.equal(separate.otter_thread_url, otherThread);
  const isolated = await dispatch(restarted, reconnected, { prompt: 'Independent task' }, undefined, otherThread);
  assert.equal(isolated.status, 'ready_for_review');
});

test('a legacy worker cannot send to Otter in place of a Work-enabled worker', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-legacy-worker-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir });
  const worker = await connectWorker(gateway, true, true, false);
  const seen = [];
  worker.on('message', payload => seen.push(JSON.parse(payload).type));
  const submitted = await gateway.submit({ prompt: 'Follow up', conversation_key: 'codex:camera' });
  const queued = await submitted.json();
  // The job waits for a capable worker instead of failing (no burst of browser_upgrade_required).
  const waiting = await gateway.status(queued.job_id, 300);
  assert.equal(waiting.status, 'queued');
  const health = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(health.incompatible_queued_jobs, 1);
  const synchronous = await gateway.complete();
  assert.equal((await synchronous.json()).error.code, 'browser_upgrade_required');
  const pong = once(worker, 'message');
  worker.send(JSON.stringify({ type: 'ping' }));
  await pong;
  assert.deepEqual(seen, ['pong']);
});

test('a local request dispatches to the browser and returns an OpenAI-shaped result', async (t) => {
  const gateway = await start(t);
  const worker = await connectWorker(gateway);
  const job = once(worker, 'message');
  const result = gateway.complete();
  const task = JSON.parse((await job)[0]);
  assert.equal(task.type, 'run');
  assert.match(task.prompt, /Quote the first line\./);
  assert.match(task.prompt, /Line 1: alpha/);
  const thread = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  worker.send(JSON.stringify({ type: 'result', id: task.id, text: 'The first line.', thread_url: thread }));
  const response = await result;
  assert.equal(response.status, 200);
  const completion = await response.json();
  assert.equal(completion.object, 'chat.completion');
  assert.deepEqual(completion.choices[0].message, { role: 'assistant', content: 'The first line.' });
  assert.equal(completion.otter_thread_url, thread);
});

test('an offline submission survives the request and returns a persisted answer for review', { timeout: 5_000 }, async (t) => {
  const tempRoot = resolve(tmpdir());
  const jobsDir = await mkdtemp(join(tempRoot, 'otter2api-job-test-'));
  t.after(async () => {
    assert.equal(dirname(jobsDir), tempRoot);
    assert.match(basename(jobsDir), /^otter2api-job-test-/);
    await rm(jobsDir, { recursive: true, force: true });
  });
  const gateway = await start(t, { jobsDir });
  const queued = await gateway.submit({ prompt: 'Read this file.', context: 'Snippet 1', request_id: 'smoke-test-1' });
  assert.equal(queued.status, 202);
  const task = await queued.json();
  assert.equal(task.status, 'queued');
  assert.equal(task.result, undefined);

  const repeated = await gateway.submit({ prompt: 'Read this file.', context: 'Snippet 1', request_id: 'smoke-test-1' });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).job_id, task.job_id);
  const conflict = await gateway.submit({ prompt: 'A different request.', request_id: 'smoke-test-1' });
  assert.equal(conflict.status, 409);

  const worker = gateway.connect();
  await once(worker, 'open');
  const claimed = new Promise(resolve => worker.on('message', payload => {
    const event = JSON.parse(payload);
    if (event.type === 'run') resolve(event);
  }));
  worker.send(JSON.stringify({ type: 'hello', token: workerToken, supports_work: true }));
  const run = await claimed;
  assert.equal(run.timeout_ms, 285_000);
  assert.match(run.prompt, /Read this file\./);
  assert.match(run.prompt, /Snippet 1/);
  assert.equal((await gateway.status(task.job_id)).status, 'running');

  const url = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const waiting = gateway.status(task.job_id, 1000);
  worker.send(JSON.stringify({ type: 'result', id: run.id, text: 'Answer to verify', thread_url: url }));
  const done = await waiting;
  assert.equal(done.status, 'ready_for_review');
  assert.deepEqual(done.source_urls, []);
  assert.deepEqual(done.result, { answer: 'Answer to verify', otter_thread_url: url });
  assert.equal(done.prompt, undefined);

  await gateway.close();
  const reloaded = await start(t, { jobsDir });
  assert.deepEqual(await reloaded.status(task.job_id), done);
});

test('a background timeout preserves the original Otter thread across restart and retry', { timeout: 5_000 }, async (t) => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-timeout-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir, timeoutMs: 120, jobTimeoutMs: 750 });
  const worker = await connectWorker(gateway);
  const dispatched = once(worker, 'message');
  const submission = { prompt: 'Review this.', request_id: 'long-review' };
  const queued = await (await gateway.submit(submission)).json();
  const run = JSON.parse((await dispatched)[0]);
  assert.equal(run.timeout_ms, 750);

  const url = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const received = once(worker, 'message');
  worker.send(JSON.stringify({ type: 'thread', id: run.id, thread_url: url }));
  worker.send(JSON.stringify({ type: 'thread', id: run.id, thread_url: 'https://example.com/' }));
  worker.send(JSON.stringify({ type: 'ping' }));
  assert.deepEqual(JSON.parse((await received)[0]), { type: 'pong' });
  const running = await gateway.status(queued.job_id, 160);
  assert.equal(running.status, 'running');
  assert.equal(running.otter_thread_url, url);
  assert.equal(running.result, undefined);

  const failed = await gateway.status(queued.job_id, 2_000);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'otter_timeout');
  assert.equal(failed.otter_thread_url, url);

  await gateway.close();
  const reloaded = await start(t, { jobsDir });
  const repeated = await reloaded.submit(submission);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), failed);
});

test('the HTTP boundary requires authentication and rejects browser origins', async (t) => {
  const gateway = await start(t);
  const unauthenticated = await fetch(`${gateway.base}/health`);
  assert.equal(unauthenticated.status, 401);
  const crossOrigin = await fetch(`${gateway.base}/health`, { headers: { ...gateway.headers, Origin: 'https://example.com' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.has('access-control-allow-origin'), false);
  const offline = await gateway.complete();
  assert.equal(offline.status, 503);
  assert.equal((await offline.json()).error.code, 'browser_offline');
});

test('only the paired browser extension can register as worker', async (t) => {
  const gateway = await start(t);
  const foreign = gateway.connect('https://example.com');
  const [failure] = await once(foreign, 'error');
  assert.match(failure.message, /403/);
  const unauthenticated = gateway.connect();
  await once(unauthenticated, 'open');
  const rejection = once(unauthenticated, 'close');
  unauthenticated.send(JSON.stringify({ type: 'hello', token: apiToken }));
  assert.equal((await rejection)[0], 1008);
  const health = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(health.browser_connected, false);
});

test('rejects unsupported inputs including removed google_docs and drive_files before dispatch', async (t) => {
  const gateway = await start(t);
  for (const body of [
    { ...input, stream: true },
    { ...input, google_docs: ['https://docs.google.com/document/d/test-doc-123/edit'] },
    { ...input, drive_files: ['https://drive.google.com/file/d/sample-text-123/view'] },
    { ...input, messages: [{ role: 'user', content: 'a'.repeat(18_001) }] },
    { ...input, messages: [{ role: 'assistant', content: 'No user task.' }] },
  ]) {
    const response = await gateway.complete(body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'invalid_request');
  }
  for (const badJob of [
    { prompt: 'Read doc', google_docs: ['https://docs.google.com/document/d/test-doc-123/edit'] },
    { prompt: 'Read drive', drive_files: ['https://drive.google.com/file/d/sample-text-123/view'] },
  ]) {
    const response = await gateway.submit(badJob);
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.equal(payload.error.code, 'invalid_request');
    assert.match(payload.error.message, /removed in 0\.7\.0/i);
  }
  const removedCompletion = await gateway.complete({
    model: 'otter',
    messages: [{ role: 'user', content: 'Read doc' }],
    google_docs: ['https://docs.google.com/document/d/test-doc-123/edit'],
  });
  assert.equal(removedCompletion.status, 400);
  const removedPayload = await removedCompletion.json();
  assert.equal(removedPayload.error.code, 'invalid_request');
  assert.match(removedPayload.error.message, /removed in 0\.7\.0/i);
});

test('enforces the Otter message limit before queuing or dispatching', async (t) => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-prompt-limit-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const oldJob = createJobStore(jobsDir).submit({ prompt: 'x'.repeat(10_001), source_urls: [] }).job;
  const gateway = await start(t, { jobsDir });
  const allowed = 'x'.repeat(10_000);
  for (const result of [
    await gateway.submit({ prompt: allowed + 'x' }),
    await gateway.submit({ prompt: allowed, context: 'More context' }),
    await gateway.complete({ messages: [{ role: 'user', content: allowed }], context: 'More context' }),
  ]) {
    assert.equal(result.status, 400);
    const { error } = await result.json();
    assert.equal(error.code, 'otter_prompt_too_long');
    assert.match(error.message, /10000/);
  }

  const worker = await connectWorker(gateway);
  const failed = await gateway.status(oldJob.job_id, 1000);
  assert.equal(failed.error?.code, 'otter_prompt_too_long');
  const next = once(worker, 'message');
  const accepted = await gateway.submit({ prompt: allowed });
  assert.equal(accepted.status, 202);
  assert.equal(JSON.parse((await next)[0]).prompt.length, 10_000);
});

test('one task runs at a time, and a timeout cancels instead of resubmitting', async (t) => {
  const gateway = await start(t, { timeoutMs: 500 });
  const worker = await connectWorker(gateway);
  const run = once(worker, 'message');
  const first = gateway.complete();
  const task = JSON.parse((await run)[0]);
  const second = await gateway.complete();
  assert.equal(second.status, 409);
  const cancellation = once(worker, 'message');
  const expired = await first;
  assert.equal(expired.status, 504);
  assert.deepEqual(JSON.parse((await cancellation)[0]), { type: 'cancel', id: task.id });
});

test('rejects reasoning_effort input, loads legacy effort records, blocks unsubmitted thread reads, and supports >100k Cyrillic answers', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-hardening-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));

  const legacyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const legacyUrl = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const legacyDoc = 'https://docs.google.com/document/d/legacy-doc/edit';
  await writeFile(join(jobsDir, `${legacyId}.json`), JSON.stringify({
    version: 1,
    job_id: legacyId,
    created_ms: Date.now() - 1000,
    updated_ms: Date.now() - 500,
    order: 1,
    source_urls: [legacyDoc],
    reasoning_effort: 'low',
    fingerprint: createHash('sha256').update('Legacy prompt').digest('hex'),
    status: 'ready_for_review',
    result: { answer: 'Legacy reply', otter_thread_url: legacyUrl, client_reasoning_effort: 'low' },
  }));

  const gateway = await start(t, { jobsDir });
  const worker = await connectWorker(gateway, true, true, true);
  const legacyStatus = await gateway.status(legacyId);
  assert.equal(legacyStatus.status, 'ready_for_review');
  assert.deepEqual(legacyStatus.source_urls, [legacyDoc]);

  for (const effort of ['low', 'max']) {
    const rejected = await gateway.submit({ prompt: 'Effort should be rejected', reasoning_effort: effort });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.code, 'invalid_request');
  }

  // Simulate otter_unavailable before submit on a shared conversation_key
  const firstRun = once(worker, 'message');
  const firstDone = await (await gateway.submit({ prompt: 'First shared', conversation_key: 'codex:proj' })).json();
  const firstCmd = JSON.parse((await firstRun)[0]);
  worker.send(JSON.stringify({ type: 'result', id: firstCmd.id, text: 'Old answer', thread_url: legacyUrl }));
  await gateway.status(firstDone.job_id, 2000);

  const secondRun = once(worker, 'message');
  const secondSub = await (await gateway.submit({ prompt: 'Never loaded', conversation_key: 'codex:proj' })).json();
  const secondCmd = JSON.parse((await secondRun)[0]);
  worker.send(JSON.stringify({ type: 'error', id: secondCmd.id, code: 'otter_unavailable' }));
  const secondFailed = await gateway.status(secondSub.job_id, 2000);
  assert.equal(secondFailed.status, 'failed');
  assert.equal(secondFailed.submitted, false);
  assert.equal(secondFailed.error.code, 'otter_unavailable');

  const blockedRead = await fetch(`${gateway.base}/v1/thread?job_id=${secondSub.job_id}`, { headers: gateway.headers });
  assert.equal(blockedRead.status, 409);
  assert.equal((await blockedRead.json()).error.code, 'otter_not_submitted');

  // Large Cyrillic answer (>120k chars, >240KB UTF-8) passes WebSocket & MAX_ANSWER
  const bigRun = once(worker, 'message');
  const bigSub = await (await gateway.submit({ prompt: 'Big output' })).json();
  const bigCmd = JSON.parse((await bigRun)[0]);
  const bigAnswer = 'Я'.repeat(130_000);
  worker.send(JSON.stringify({ type: 'result', id: bigCmd.id, text: bigAnswer, thread_url: legacyUrl }));
  const bigDone = await gateway.status(bigSub.job_id, 2000);
  assert.equal(bigDone.status, 'ready_for_review');
  assert.equal(bigDone.result.answer.length, 130_000);

  // Un-reloaded 0.4.0 worker (supports_progress=true without max_timeout_ms) gets capped at 600_000
  worker.close();
  await once(worker, 'close');
  const worker040 = await gateway.connect();
  await once(worker040, 'open');
  const ready040 = once(worker040, 'message');
  worker040.send(JSON.stringify({ type: 'hello', token: workerToken, supports_threads: true, supports_progress: true, supports_work: true }));
  assert.equal(JSON.parse((await ready040)[0]).type, 'ready');
  const cappedRun = once(worker040, 'message');
  await gateway.submit({ prompt: 'Legacy 0.4.0 cap test' });
  const cappedCmd = JSON.parse((await cappedRun)[0]);
  assert.equal(cappedCmd.timeout_ms, 600_000);
});

test('concurrent fetch_thread runs alongside active jobs, browser_busy includes context, and a zombie worker ack timeout is not called unsent', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-concurrent-ack-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir, ackTimeoutMs: 60 });
  const worker = gateway.connect();
  await once(worker, 'open');
  const ready = once(worker, 'message');
  worker.send(JSON.stringify({
    type: 'hello',
    token: workerToken,
    supports_threads: true,
    supports_progress: true,
    supports_work: true,
    supports_concurrent_reads: true,
    max_timeout_ms: 900_000,
  }));
  assert.equal(JSON.parse((await ready)[0]).type, 'ready');

  const url = 'https://otter.ai/otter-chat?threadUUID=fb271fd5-01ad-4af7-b685-323508540969';
  const activeRunWait = once(worker, 'message');
  const activeJob = await (await gateway.submit({ prompt: 'Long active task' })).json();
  const activeCmd = JSON.parse((await activeRunWait)[0]);
  worker.send(JSON.stringify({ type: 'progress', id: activeCmd.id, phase: 'generating' }));
  await gateway.status(activeJob.job_id);

  // /v1/chat/completions queues behind the active job instead of failing with browser_busy
  const queuedJob = await (await gateway.submit({ prompt: 'Queued second task' })).json();
  assert.equal(queuedJob.status, 'queued');
  const syncAbort = new AbortController();
  const syncQueued = fetch(`${gateway.base}/v1/chat/completions`, {
    method: 'POST', headers: { ...gateway.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(input), signal: syncAbort.signal,
  });
  await new Promise(r => setTimeout(r, 40));
  const healthQueued = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(healthQueued.queued_jobs, 2);
  syncAbort.abort();
  await assert.rejects(syncQueued, { name: 'AbortError' });

  // Concurrent fetch_thread succeeds while activeCmd is running
  const incomingRead = new Promise(resolve => worker.on('message', payload => {
    const parsed = JSON.parse(payload);
    if (parsed.type === 'fetch_thread') resolve(parsed);
  }));
  const readPromise = fetch(`${gateway.base}/v1/thread?thread_uuid=fb271fd5-01ad-4af7-b685-323508540969`, { headers: gateway.headers });
  const readCmd = await incomingRead;
  worker.send(JSON.stringify({ type: 'result', id: readCmd.id, text: 'Concurrent answer.', thread_url: url }));
  const readRes = await readPromise;
  assert.equal(readRes.status, 200);
  const readBody = await readRes.json();
  assert.equal(readBody.scope, 'latest_in_thread');
  assert.equal(readBody.answer, 'Concurrent answer.');

  // Finish active job, then let queued job hit ackTimeoutMs against silent zombie worker
  const ackedZombieDispatch = once(worker, 'message');
  worker.send(JSON.stringify({ type: 'result', id: activeCmd.id, text: 'Done.', thread_url: url }));
  await gateway.status(activeJob.job_id, 1000);
  await ackedZombieDispatch;

  const failedZombie = await gateway.status(queuedJob.job_id, 1000);
  assert.equal(failedZombie.status, 'failed');
  assert.equal(failedZombie.error.code, 'browser_disconnected');
  // The silent worker may still act on the run, so the gateway must not claim it was never sent.
  assert.equal(failedZombie.submitted, undefined);
  assert.equal(failedZombie.next_action, 'check_history');
});

test('parallel worker runs up to max_concurrency jobs across agents, serializes shared conversations, and isolates slot timeouts', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-parallel-slots-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir, timeoutMs: 140, jobTimeoutMs: 5_000, ackTimeoutMs: 5_000 });
  const worker = gateway.connect();
  await once(worker, 'open');
  const ready = once(worker, 'message');
  const inbound = [];
  worker.on('message', payload => inbound.push(JSON.parse(payload)));
  worker.send(JSON.stringify({
    type: 'hello',
    token: workerToken,
    max_concurrency: 3,
    supports_threads: true,
    supports_progress: true,
    supports_work: true,
    supports_concurrent_reads: true,
    max_timeout_ms: 900_000,
  }));
  assert.equal(JSON.parse((await ready)[0]).type, 'ready');

  const waitForRuns = async count => {
    const deadline = Date.now() + 2_000;
    while (inbound.filter(m => m.type === 'run').length < count) {
      assert.ok(Date.now() < deadline, `Expected ${count} run commands`);
      await new Promise(r => setTimeout(r, 15));
    }
    return inbound.filter(m => m.type === 'run');
  };

  const a1 = await (await gateway.submit({ prompt: 'Alpha turn 1', conversation_key: 'antigravity:alpha' })).json();
  const a2 = await (await gateway.submit({ prompt: 'Alpha turn 2', conversation_key: 'antigravity:alpha' })).json();
  const b1 = await (await gateway.submit({ prompt: 'Beta turn 1', conversation_key: 'antigravity:beta' })).json();
  const syncThirdSlot = gateway.complete();

  const runs = await waitForRuns(3);
  assert.equal(runs.length, 3);
  const runByPrompt = text => runs.find(r => r.prompt.includes(text));
  const runA1 = runByPrompt('Alpha turn 1');
  const runB1 = runByPrompt('Beta turn 1');
  const runSync = runByPrompt('Quote the first line.');
  assert.ok(runA1 && runB1 && runSync);

  worker.send(JSON.stringify({ type: 'progress', id: runA1.id, phase: 'generating' }));
  worker.send(JSON.stringify({ type: 'progress', id: runB1.id, phase: 'generating' }));

  const a2State = await gateway.status(a2.job_id);
  assert.equal(a2State.status, 'queued');
  assert.equal(a2State.blocked_by_conversation, true);

  const healthBusy = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(healthBusy.busy, true);
  assert.equal(healthBusy.saturated, true);
  assert.equal(healthBusy.active_jobs, 3);
  assert.equal(healthBusy.max_concurrency, 3);
  assert.equal(healthBusy.queued_jobs, 1);

  const syncOverflowAbort = new AbortController();
  const syncOverflow = fetch(`${gateway.base}/v1/chat/completions`, {
    method: 'POST', headers: { ...gateway.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(input), signal: syncOverflowAbort.signal,
  });
  await new Promise(r => setTimeout(r, 40));
  const healthOverflow = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(healthOverflow.queued_jobs, 2);
  syncOverflowAbort.abort();
  await assert.rejects(syncOverflow, { name: 'AbortError' });

  // Let the 3rd slot (syncThirdSlot) time out at 140ms; the job keeps running in the background (not cancelled)
  const syncExpired = await syncThirdSlot;
  assert.equal(syncExpired.status, 504);
  const expiredBody = await syncExpired.json();
  assert.equal(expiredBody.error.code, 'otter_timeout');
  assert.equal(inbound.some(m => m.type === 'cancel' && m.id === runSync.id), false);
  const syncJobId = expiredBody.error.message.match(/job_id ([0-9a-f-]+)/)?.[1];
  assert.ok(syncJobId);
  worker.send(JSON.stringify({ type: 'result', id: runSync.id, text: 'Sync late answer', thread_url: 'https://otter.ai/otter-chat?threadUUID=cccccccc-cccc-4ccc-8ccc-cccccccccccc' }));
  assert.equal((await gateway.status(syncJobId, 1000)).status, 'ready_for_review');
  assert.equal(worker.readyState, WebSocket.OPEN);
  assert.equal((await gateway.status(a1.job_id)).status, 'running');
  assert.equal((await gateway.status(b1.job_id)).status, 'running');

  const urlAlpha = 'https://otter.ai/otter-chat?threadUUID=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const urlBeta = 'https://otter.ai/otter-chat?threadUUID=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  worker.send(JSON.stringify({ type: 'result', id: runA1.id, text: 'Alpha 1 answer', thread_url: urlAlpha }));
  assert.equal((await gateway.status(a1.job_id, 1_000)).status, 'ready_for_review');

  // syncOverflow stayed queued after its HTTP client aborted and took the freed slot; Alpha turn 2 runs when Alpha 1 finishes.
  const runsAfterAlpha = await waitForRuns(5);
  const runA2 = runsAfterAlpha.find(r => r.prompt.includes('Alpha turn 2'));
  assert.ok(runA2);
  assert.equal(runA2.thread_url, urlAlpha);

  worker.send(JSON.stringify({ type: 'result', id: runB1.id, text: 'Beta 1 answer', thread_url: urlBeta }));
  worker.send(JSON.stringify({ type: 'result', id: runA2.id, text: 'Alpha 2 answer', thread_url: urlAlpha }));
  assert.equal((await gateway.status(b1.job_id, 1_000)).status, 'ready_for_review');
  assert.equal((await gateway.status(a2.job_id, 1_000)).status, 'ready_for_review');
});

test('/v1/chat/completions queues behind busy slots and returns the OpenAI response once completed', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-sync-queue-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  const gateway = await start(t, { jobsDir });
  const worker = await connectWorker(gateway, true, true, true);
  // max_concurrency defaults to 1 in connectWorker
  const firstRun = once(worker, 'message');
  const first = await (await gateway.submit({ prompt: 'First in slot' })).json();
  const run1 = JSON.parse((await firstRun)[0]);

  const completionPromise = gateway.complete({ model: 'otter', messages: [{ role: 'user', content: 'Wait in queue' }] });
  await new Promise(r => setTimeout(r, 40));
  const health = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(health.queued_jobs, 1);

  const secondRun = once(worker, 'message');
  const url = 'https://otter.ai/otter-chat?threadUUID=dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  worker.send(JSON.stringify({ type: 'result', id: run1.id, text: 'First answer', thread_url: url }));
  assert.equal((await gateway.status(first.job_id, 1_000)).status, 'ready_for_review');

  const run2 = JSON.parse((await secondRun)[0]);
  assert.match(run2.prompt, /Wait in queue/);
  worker.send(JSON.stringify({ type: 'result', id: run2.id, text: 'Queued completion answer', thread_url: url }));

  const res = await completionPromise;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, 'Queued completion answer');
  assert.equal(body.otter_thread_url, url);
});

test('stages local files for POST /v1/jobs, streams chunks over WebSocket, cleans staging, and enforces idempotency', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-gateway-files-'));
  const assetDir = await mkdtemp(join(tmpdir(), 'otter2api-gateway-assets-'));
  t.after(async () => {
    await rm(jobsDir, { recursive: true, force: true });
    await rm(assetDir, { recursive: true, force: true });
  });
  const imgPath = join(assetDir, 'mockup.png');
  const payload = Buffer.from('FAKE_PNG_BINARY_CONTENT_123');
  await writeFile(imgPath, payload);

  const gateway = await start(t, { jobsDir });
  const worker = gateway.connect();
  await once(worker, 'open');
  const ready = once(worker, 'message');
  const inbound = [];
  worker.on('message', raw => inbound.push(JSON.parse(raw)));
  worker.send(JSON.stringify({
    type: 'hello',
    token: workerToken,
    supports_threads: true,
    supports_progress: true,
    supports_work: true,
    supports_concurrent_reads: true,
    supports_files: true,
    max_concurrency: 2,
    max_timeout_ms: 900_000,
  }));
  assert.equal(JSON.parse((await ready)[0]).type, 'ready');

  const health = await (await fetch(`${gateway.base}/health`, { headers: gateway.headers })).json();
  assert.equal(health.browser_files_ready, true);

  const subRes = await gateway.submit({
    prompt: 'Inspect mockup.',
    files: [imgPath],
    request_id: 'upload-req-1',
    conversation_key: 'antigravity:design',
  });
  assert.equal(subRes.status, 202);
  const sub = await subRes.json();
  assert.deepEqual(sub.attachments, [{ name: 'mockup.png', mime: 'image/png', size: payload.length }]);

  const deadline = Date.now() + 2_000;
  while (!inbound.some(m => m.type === 'run')) {
    assert.ok(Date.now() < deadline);
    await new Promise(r => setTimeout(r, 10));
  }
  const runCmd = inbound.find(m => m.type === 'run');
  assert.deepEqual(runCmd.files, [{ id: 'f1', name: 'mockup.png', mime: 'image/png', size: payload.length }]);

  // Repeat with exact same file & prompt -> idempotent 200 hit
  const replay = await gateway.submit({
    prompt: 'Inspect mockup.',
    files: [imgPath],
    request_id: 'upload-req-1',
    conversation_key: 'antigravity:design',
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).job_id, sub.job_id);

  // Pull chunk over WS
  worker.send(JSON.stringify({ type: 'file_chunk_req', req_id: 'c1', id: runCmd.id, file_id: 'f1', offset: 0 }));
  while (!inbound.some(m => m.type === 'file_chunk_res')) {
    assert.ok(Date.now() < deadline);
    await new Promise(r => setTimeout(r, 10));
  }
  const chunkRes = inbound.find(m => m.type === 'file_chunk_res');
  assert.equal(chunkRes.req_id, 'c1');
  assert.equal(chunkRes.eof, true);
  assert.equal(chunkRes.bytes, payload.length);
  assert.deepEqual(Buffer.from(chunkRes.data_b64, 'base64'), payload);

  // Complete job and verify staged directory was removed
  const thread = 'https://otter.ai/otter-chat?threadUUID=12345678-1234-4123-8123-123456789012';
  worker.send(JSON.stringify({ type: 'result', id: runCmd.id, text: 'Header looks misaligned.', thread_url: thread }));
  const done = await gateway.status(sub.job_id, 1_000);
  assert.equal(done.status, 'ready_for_review');

  await new Promise(r => setTimeout(r, 50));
  const uploadEntries = await import('node:fs/promises').then(fs => fs.readdir(join(jobsDir, 'uploads')));
  assert.deepEqual(uploadEntries, []);

  // Modifying file with same request_id triggers 409 idempotency_conflict
  await writeFile(imgPath, Buffer.from('CHANGED_PNG'));
  const modifiedConflict = await gateway.submit({
    prompt: 'Inspect mockup.',
    files: [imgPath],
    request_id: 'upload-req-1',
    conversation_key: 'antigravity:design',
  });
  assert.equal(modifiedConflict.status, 409);

  // Worker without supports_files rejects file jobs cleanly
  worker.close();
  await once(worker, 'close');
  const oldWorker = await connectWorker(gateway, true, true, true);
  const unsupported = await (await gateway.submit({ prompt: 'Old worker upload', files: [imgPath] })).json();
  const waitingOld = await gateway.status(unsupported.job_id, 300);
  assert.equal(waitingOld.status, 'queued', 'a file job waits for a worker that supports files');
  assert.equal(waitingOld.submitted, undefined);
  oldWorker.close();
});

test('maps otter_network_error and allowlisted diagnostic reasons into actionable error messages without interpolating arbitrary text', async t => {
  const jobsDir = await mkdtemp(join(tmpdir(), 'otter2api-neterr-gw-test-'));
  t.after(() => rm(jobsDir, { recursive: true, force: true }));
  // This test replays many pre-send failures on purpose; the dispatch pause is tested separately.
  const gateway = await start(t, { jobsDir, breakerThreshold: Infinity });
  const worker = await connectWorker(gateway, true, true);

  const runCase = async (prompt, errorPacket) => {
    const waiting = once(worker, 'message');
    const sub = await (await gateway.submit({ prompt })).json();
    const runCmd = JSON.parse((await waiting)[0]);
    worker.send(JSON.stringify({ type: 'error', id: runCmd.id, ...errorPacket }));
    return gateway.status(sub.job_id, 1_000);
  };

  const netFailed = await runCase('Check network failure.', { code: 'otter_network_error', reason: 'chrome_error_page' });
  assert.equal(netFailed.status, 'failed');
  assert.equal(netFailed.submitted, false);
  assert.equal(netFailed.error.code, 'otter_network_error');
  assert.match(netFailed.error.message, /network, VPN, or system proxy/i);
  assert.match(netFailed.error.message, /error page/i);

  const uiFailed = await runCase('Check composer failure.', { code: 'otter_interface', reason: 'composer_not_found' });
  assert.equal(uiFailed.status, 'failed');
  assert.equal(uiFailed.submitted, false);
  assert.equal(uiFailed.error.code, 'otter_interface');
  assert.match(uiFailed.error.message, /composer/i);

  const unknownReasonFailed = await runCase('Check injected reason.', { code: 'otter_interface', reason: 'secret-token-https://evil.test' });
  assert.equal(unknownReasonFailed.status, 'failed');
  assert.equal(unknownReasonFailed.error.code, 'otter_interface');
  assert.ok(!unknownReasonFailed.error.message.includes('secret-token'));
  assert.ok(!unknownReasonFailed.error.message.includes('evil.test'));

  const mismatchedReason = await runCase('Check mismatched code/reason pair.', { code: 'otter_login', reason: 'chrome_error_page' });
  assert.equal(mismatchedReason.status, 'failed');
  assert.equal(mismatchedReason.error.code, 'otter_login');
  assert.ok(!mismatchedReason.error.message.includes('Chrome showed an error page'));
  assert.ok(netFailed.error.message.length <= 500 && uiFailed.error.message.length <= 500);

  for (const [packet, expectedMatch] of [
    [{ code: 'otter_work_unavailable', reason: 'sidebar_not_found' }, /AI Chat sidebar/i],
    [{ code: 'otter_work_unavailable', reason: 'classic_shell_persisted' }, /classic chat shell/i],
    [{ code: 'otter_work_unavailable', reason: 'work_toggle_unavailable' }, /Work mode toggle/i],
    [{ code: 'otter_work_unavailable', reason: 'recovery_budget_exhausted' }, /recovery time budget/i],
    [{ code: 'otter_work_unavailable', reason: 'new_chat_nav_failed' }, /clean Work chat/i],
    [{ code: 'otter_work_unavailable', reason: 'page_not_loaded' }, /did not finish rendering/i],
    [{ code: 'otter_work_unavailable', reason: 'seed_tab_timeout' }, /seed chat tab timed out/i],
    [{ code: 'otter_unavailable', reason: 'page_not_loaded' }, /did not finish rendering/i],
    [{ code: 'otter_unavailable', reason: 'seed_tab_timeout' }, /seed chat tab timed out/i],
    [{ code: 'otter_unavailable', reason: 'recovery_budget_exhausted' }, /recovery time budget/i],
    [{ code: 'otter_upload_failed', reason: 'upload_partial_limit' }, /10-file/i],
    [{ code: 'otter_upload_failed', reason: 'upload_not_started' }, /did not start/i],
    [{ code: 'otter_upload_failed', reason: 'upload_rejected_by_otter' }, /rejected/i],
    [{ code: 'otter_upload_failed', reason: 'upload_timeout' }, /timed out/i],
    [{ code: 'otter_upload_failed', reason: 'upload_staging_incomplete' }, /staging did not finish/i],
  ]) {
    const res = await runCase(`Check ${packet.code}:${packet.reason}`, packet);
    assert.equal(res.error.code, packet.code);
    assert.match(res.error.message, expectedMatch);
    assert.ok(res.error.message.length <= 500);
  }

  const crossCodeMismatch = await runCase('Check cross-code upload mismatch.', { code: 'otter_work_unavailable', reason: 'upload_partial_limit' });
  assert.equal(crossCodeMismatch.error.code, 'otter_work_unavailable');
  assert.ok(!crossCodeMismatch.error.message.includes('10-file'));

  for (const extraField of [{ effort: 'max' }, { reasoning_effort: 'max' }]) {
    const rejected = await gateway.submit({ prompt: 'Hi', ...extraField });
    assert.equal(rejected.status, 400);
    const body = await rejected.json();
    assert.equal(body.error?.code, 'invalid_request');
    assert.match(body.error?.message, /Do not pass effort or reasoning_effort/i);
  }
});
