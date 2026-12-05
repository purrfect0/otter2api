export async function monitorResponse({
  deadline, idleMs = 180_000, streamingIdleMs = Math.max(idleMs, 420_000), finalMs = 20_000, pollMs = 1_500,
  read, report, cancelled = () => false,
  now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  let lastProgress = now();
  let lastSnapshot;
  let finalUntil;

  while (!cancelled()) {
    const snapshot = await read();
    if (cancelled() || snapshot?.text || snapshot?.code) return snapshot;
    if (!snapshot?.phase) return { code: 'otter_answer' };
    const time = now();
    const changed = snapshot.phase !== lastSnapshot?.phase || snapshot.revision !== lastSnapshot?.revision;
    if (changed) lastProgress = time;
    lastSnapshot = snapshot;
    const nearDeadline = time >= deadline - finalMs;
    if (changed && finalUntil !== undefined) finalUntil = nearDeadline ? deadline : undefined;

    const activeIdleMs = snapshot.streaming ? streamingIdleMs : idleMs;
    if (nearDeadline || time - lastProgress >= activeIdleMs) {
      if (finalUntil === undefined) {
        finalUntil = Math.min(deadline, time + finalMs);
        report('final_check');
      }
    } else if (changed && finalUntil === undefined) {
      report(snapshot.phase);
    }

    if (time >= deadline) return { code: 'otter_timeout' };
    if (finalUntil !== undefined && time >= finalUntil) return { code: 'otter_idle_timeout' };
    await wait(Math.min(pollMs, (finalUntil ?? deadline) - time));
  }
}
