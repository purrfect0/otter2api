import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monitorResponse } from '../extension/browser-run.js';

test('activity extends the idle deadline and a late answer can arrive during final check', async () => {
  let clock = 0;
  const phases = [];
  const result = await monitorResponse({
    deadline: 100,
    idleMs: 24,
    finalMs: 16,
    pollMs: 4,
    now: () => clock,
    wait: async ms => { clock += ms; },
    read: async () => clock >= 92
      ? { text: 'completed', thread_url: 'thread' }
      : { phase: 'generating', revision: Math.min(4, Math.floor(clock / 16)) },
    report: phase => phases.push(phase),
  });
  assert.equal(result.text, 'completed');
  assert.ok(phases.includes('final_check'));
  assert.ok(clock >= 92 && clock < 100);
});

test('an unchanged view fails after the idle window and a bounded final check', async () => {
  let clock = 0;
  const phases = [];
  const result = await monitorResponse({
    deadline: 100,
    idleMs: 24,
    finalMs: 16,
    pollMs: 4,
    now: () => clock,
    wait: async ms => { clock += ms; },
    read: async () => ({ phase: 'waiting_for_response', revision: 0 }),
    report: phase => phases.push(phase),
  });
  assert.equal(result.code, 'otter_idle_timeout');
  assert.equal(phases.at(-1), 'final_check');
  assert.equal(clock, 40);
});

test('active streaming extends the inactivity window past idleMs before entering final check', async () => {
  let clock = 0;
  const phases = [];
  const result = await monitorResponse({
    deadline: 200,
    idleMs: 20,
    streamingIdleMs: 60,
    finalMs: 12,
    pollMs: 10,
    now: () => clock,
    wait: async ms => { clock += ms; },
    read: async () => clock >= 50
      ? { text: 'late stream answer', thread_url: 'thread' }
      : { phase: 'generating', revision: 1, streaming: true },
    report: phase => phases.push(phase),
  });
  assert.equal(result.text, 'late stream answer');
  assert.equal(phases.includes('final_check'), false);
  assert.equal(clock, 50);
});
