import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createJobStore } from '../src/jobs.mjs';

function temporaryStore(t) {
  const root = resolve(tmpdir());
  const directory = mkdtempSync(join(root, 'otter2api-store-test-'));
  t.after(() => {
    assert.equal(dirname(directory), root);
    assert.match(basename(directory), /^otter2api-store-test-/);
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

test('restart never resubmits interrupted work and restores queued jobs in order', async t => {
  const directory = temporaryStore(t);
  const clock = { now: () => 1_800_000_000_000 };
  const original = createJobStore(directory, clock);
  const first = original.submit({ prompt: 'Possibly sent.', source_urls: [] }).job;
  const second = original.submit({ prompt: 'Next.', source_urls: [] }).job;
  const third = original.submit({ prompt: 'Last.', source_urls: [] }).job;
  assert.equal(original.takeNext().job_id, first.job_id);

  const recovered = createJobStore(directory, clock);
  const interrupted = await recovered.status(first.job_id, 0, new AbortController().signal);
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.error.code, 'outcome_unknown');
  const saved = JSON.parse(readFileSync(join(directory, `${first.job_id}.json`), 'utf8'));
  assert.equal(saved.prompt, undefined);
  assert.equal(recovered.takeNext().job_id, second.job_id);
  assert.equal(recovered.takeNext().job_id, third.job_id);
});

test('cancelling a status wait leaves the job running for other clients', async t => {
  const jobs = createJobStore(temporaryStore(t));
  const submitted = jobs.submit({ prompt: 'Complete this.', source_urls: [] }).job;
  const running = jobs.takeNext();
  const stopped = new AbortController();
  const abandoned = jobs.status(submitted.job_id, 25000, stopped.signal);
  const waiting = jobs.status(submitted.job_id, 25000, new AbortController().signal);
  stopped.abort();
  assert.equal((await abandoned).status, 'running');
  jobs.reportProgress(running.job_id, 'generating');
  jobs.complete(running, { answer: 'Review this.', otter_thread_url: 'https://otter.ai/otter-chat?threadUUID=fcb2e4d3-30c9-41ae-9f87-148f011665dd' });
  const done = await waiting;
  assert.equal(done.status, 'ready_for_review');
  assert.equal(done.phase, 'completed', 'terminal success must not keep reporting an in-progress phase');
  assert.equal(done.last_observed_phase, 'generating');
});

test('evicts oldest terminal records at maxStored instead of throwing queue_full, while preserving active jobs', async t => {
  let clock = 1_800_000_000_000;
  const jobs = createJobStore(temporaryStore(t), { now: () => clock, maxPending: 3, maxStored: 4 });
  const thread = 'https://otter.ai/otter-chat?threadUUID=fcb2e4d3-30c9-41ae-9f87-148f011665dd';
  const ids = [];
  for (let i = 0; i < 4; i++) {
    clock += 1_000;
    const sub = jobs.submit({
      prompt: `Task ${i}`,
      source_urls: [],
      ...(i === 0 ? { request_id: 'evictable-req' } : {}),
    }).job;
    ids.push(sub.job_id);
    const running = jobs.takeNext();
    clock += 1_000;
    if (i % 2 === 0) jobs.complete(running, { answer: `Done ${i}`, otter_thread_url: thread });
    else jobs.fail(running, { code: 'otter_timeout', message: 'Timed out' });
  }
  assert.equal(jobs.storedCount(), 4);
  assert.throws(
    () => jobs.submit({ prompt: 'Conflicting reuse before eviction', source_urls: [], request_id: 'evictable-req' }),
    error => error.code === 'idempotency_conflict',
  );
  assert.equal((await jobs.status(ids[0], 0, new AbortController().signal)).status, 'ready_for_review');

  clock += 1_000;
  const fifth = jobs.submit({ prompt: 'Fresh task after full store', source_urls: [] });
  assert.equal(fifth.created, true);
  assert.equal(fifth.job.status, 'queued');
  assert.equal(fifth.job.queue_position, 1);
  assert.equal(jobs.storedCount(), 4);
  await assert.rejects(
    () => Promise.resolve().then(() => jobs.status(ids[0], 0, new AbortController().signal)),
    error => error.code === 'job_not_found' && /exact job_id/i.test(error.message),
  );
  assert.equal((await jobs.status(ids[3], 0, new AbortController().signal)).status, 'failed');

  const reusedAfterEvict = jobs.submit({ prompt: 'Active 2', source_urls: [], request_id: 'evictable-req' });
  assert.equal(reusedAfterEvict.created, true);
  jobs.submit({ prompt: 'Active 3', source_urls: [] });
  assert.throws(
    () => jobs.submit({ prompt: 'Exceeds maxPending', source_urls: [] }),
    error => error.code === 'queue_full',
  );
  assert.ok(jobs.takeNext());
  assert.ok(jobs.takeNext());
  assert.ok(jobs.takeNext());
  assert.equal(jobs.runningCount(), 3, 'multiple anonymous jobs without conversation_key run concurrently');
});

test('serializes turns per conversation_key while dispatching other agents in fair round-robin order', async t => {
  const jobs = createJobStore(temporaryStore(t));
  const urlA = 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111';
  const urlB = 'https://otter.ai/otter-chat?threadUUID=22222222-2222-4222-8222-222222222222';

  const a1 = jobs.submit({ prompt: 'A1', source_urls: [], conversation_key: 'antigravity:ya.player' }).job;
  const a2 = jobs.submit({ prompt: 'A2', source_urls: [], conversation_key: 'antigravity:ya.player' }).job;
  const a3 = jobs.submit({ prompt: 'A3', source_urls: [], conversation_key: 'antigravity:ya.player' }).job;
  const b1 = jobs.submit({ prompt: 'B1', source_urls: [], conversation_key: 'antigravity:ssj-client' }).job;
  const b2 = jobs.submit({ prompt: 'B2', source_urls: [], conversation_key: 'antigravity:ssj-client' }).job;
  const c1 = jobs.submit({ prompt: 'C1', source_urls: [], conversation_key: 'antigravity:panel-final' }).job;

  const run1 = jobs.takeNext();
  assert.equal(run1.job_id, a1.job_id);
  const a2Queued = await jobs.status(a2.job_id, 0, new AbortController().signal);
  const b1Queued = await jobs.status(b1.job_id, 0, new AbortController().signal);
  assert.equal(a2Queued.blocked_by_conversation, true);
  assert.equal(a2Queued.blocking_job_id, a1.job_id);
  assert.equal(a2Queued.running_jobs, 1);
  assert.equal(b1Queued.queue_position, 1);
  assert.equal(b1Queued.blocked_by_conversation, undefined);
  assert.equal(b1Queued.blocking_job_id, undefined);

  const run2 = jobs.takeNext();
  assert.equal(run2.job_id, b1.job_id);
  const run3 = jobs.takeNext();
  assert.equal(run3.job_id, c1.job_id);
  assert.equal(jobs.takeNext(), null, 'remaining queued jobs belong to running conversations');
  assert.equal(jobs.runningCount(), 3);

  jobs.linkThread(run1.job_id, urlA);
  jobs.complete(run1, { answer: 'Ans A1', otter_thread_url: urlA });
  jobs.linkThread(run2.job_id, urlB);
  jobs.complete(run2, { answer: 'Ans B1', otter_thread_url: urlB });

  const d1 = jobs.submit({ prompt: 'D1', source_urls: [], conversation_key: 'antigravity:azs' }).job;
  const run4 = jobs.takeNext();
  assert.equal(run4.job_id, d1.job_id, 'new agent lane runs ahead of lanes that already ran');
  const run5 = jobs.takeNext();
  assert.equal(run5.job_id, a2.job_id);
  assert.equal(run5.otter_thread_url, urlA);
  const run6 = jobs.takeNext();
  assert.equal(run6.job_id, b2.job_id);
  assert.equal(run6.otter_thread_url, urlB);
  assert.equal(a3.status, 'queued');
});

test('latestWorkThread returns newest ready_for_review thread URL and falls back to conversations/work', t => {
  const dir = temporaryStore(t);
  let clock = 1_800_000_000_000;
  const jobs = createJobStore(dir, { now: () => clock });
  assert.equal(jobs.latestWorkThread(), undefined);

  const olderUrl = 'https://otter.ai/otter-chat?threadUUID=11111111-1111-4111-8111-111111111111';
  const newerUrl = 'https://otter.ai/otter-chat?threadUUID=22222222-2222-4222-8222-222222222222';
  const j1 = jobs.submit({ prompt: 'Old', source_urls: [], conversation_key: 'antigravity:old' }).job;
  const r1 = jobs.takeNext();
  clock += 1000;
  jobs.complete(r1, { answer: 'A1', otter_thread_url: olderUrl });
  assert.equal(jobs.latestWorkThread(), olderUrl);

  const j2 = jobs.submit({ prompt: 'New', source_urls: [], conversation_key: 'antigravity:new' }).job;
  const r2 = jobs.takeNext();
  clock += 1000;
  jobs.complete(r2, { answer: 'A2', otter_thread_url: newerUrl });
  assert.equal(jobs.latestWorkThread(), newerUrl);

  // Also test fallback to conversations/work/ on a fresh store with no terminal job records
  const fallbackDir = temporaryStore(t);
  const convDir = join(fallbackDir, 'conversations', 'work');
  mkdirSync(convDir, { recursive: true });
  const convUrl = 'https://otter.ai/otter-chat?threadUUID=33333333-3333-4333-8333-333333333333';
  writeFileSync(join(convDir, 'saved.json'), JSON.stringify(convUrl));
  const fallbackStore = createJobStore(fallbackDir);
  assert.equal(fallbackStore.latestWorkThread(), convUrl);
  assert.ok(j1.job_id && j2.job_id);
});
