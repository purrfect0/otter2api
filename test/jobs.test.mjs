import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  jobs.complete(running, { answer: 'Review this.', otter_thread_url: 'https://otter.ai/otter-chat?threadUUID=fcb2e4d3-30c9-41ae-9f87-148f011665dd' });
  assert.equal((await waiting).status, 'ready_for_review');
});
