import { createHash, randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { fetchThreadSchema, statusInputSchema, submitSchema, taskSchema, VERSION } from './contract.mjs';
import { apiRequest } from './local.mjs';

function errorResult(error) {
  const message = error.code ? `${error.code}: ${error.message}` : error.message;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function jobResult(job) {
  return { structuredContent: job, content: [{ type: 'text', text: JSON.stringify(job) }] };
}

// otter_ask runs through the persistent job queue and waits at most this long, which stays under
// common MCP tool timeouts (Codex: 125 s). A longer answer is not lost: the job keeps running and
// the caller continues with otter_status.
const ASK_WAIT_MS = 100_000;
// An identical otter_ask repeated while its job is still pending (for example after a client-side
// tool timeout) joins that job instead of sending the prompt to Otter a second time. The key is
// per MCP process and is dropped once the job ends, so a later identical question is asked anew.
const ASK_DEDUPE_MS = 15 * 60_000;
const pendingAsks = new Map();

function stillWorking(job, note) {
  return {
    structuredContent: job,
    content: [{
      type: 'text',
      text: `${note} (status ${job.status}${job.phase ? `, phase ${job.phase}` : ''}). ` +
        `job_id: ${job.job_id}. Continue with otter_status for this job_id; do not ask again.`,
    }],
  };
}

serveStdio(() => {
  const server = new McpServer({ name: 'otter2api', version: VERSION });
  server.registerTool('otter_ask', {
    title: 'Ask Otter AI',
    description: 'Ask the signed-in Otter AI Chat a short question in a new chat and wait up to ~100 s for the answer. Allowed fields: prompt, files, context (do not pass effort/reasoning_effort; max reasoning effort is enforced automatically). Attach up to 10 local files (PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD, <=25 MiB each / 100 MiB total). Runs through the job queue: if the answer takes longer, the result contains a job_id — continue with otter_status and do NOT ask again. For reviews and multi-turn work prefer otter_submit with conversation_key.',
    inputSchema: taskSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ prompt, files, context }, ctx) => {
    // The wait budget starts before the files are staged. Staging itself is not cut short: an
    // abort mid-POST keeps the request_id below, so a retried ask joins the job it created.
    const deadline = Date.now() + ASK_WAIT_MS;
    const signal = ctx.mcpReq.signal;
    const key = createHash('sha256').update(JSON.stringify([prompt, files ?? null, context ?? null])).digest('hex');
    for (const [stale, entry] of pendingAsks) if (Date.now() - entry.at > ASK_DEDUPE_MS) pendingAsks.delete(stale);
    const fresh = () => {
      const created = { requestId: `mcp-ask-${randomUUID()}`, at: Date.now() };
      pendingAsks.set(key, created);
      return created;
    };
    let entry = pendingAsks.get(key);
    const reused = Boolean(entry);
    entry ??= fresh();
    const post = requestId => apiRequest('/v1/jobs', {
      request_id: requestId,
      prompt,
      ...(files ? { files } : {}),
      ...(context ? { context } : {}),
    }, signal);
    try {
      let job;
      try {
        job = await post(entry.requestId);
      } catch (error) {
        // The attached files changed since the pending ask, so this is a different question.
        if (!reused || error.code !== 'idempotency_conflict') throw error;
        entry = fresh();
        job = await post(entry.requestId);
      }
      if (reused && job.status === 'failed' && job.next_action === 'resubmit_safe') {
        // The earlier copy provably never reached Otter: ask again under a fresh id.
        entry = fresh();
        job = await post(entry.requestId);
      }
      if (job.status === 'queued') {
        const health = await apiRequest('/health', undefined, signal).catch(() => null);
        if (health?.browser_connected === false) {
          return stillWorking(job, 'The Otter browser is offline; the question is queued and will be sent once it reconnects');
        }
      }
      const pending = status => status === 'queued' || status === 'running' || status === 'recovering';
      while (pending(job.status) && deadline - Date.now() > 1_000) {
        job = await apiRequest(`/v1/jobs/${job.job_id}`, undefined, signal, { wait_ms: Math.min(25_000, deadline - Date.now()) });
      }
      if (!pending(job.status)) pendingAsks.delete(key);
      if (job.status === 'ready_for_review') {
        const url = job.result.otter_thread_url;
        return { content: [{ type: 'text', text: url ? `${job.result.answer}\n\nOtter chat: ${url}` : job.result.answer }] };
      }
      if (job.status === 'failed') {
        return errorResult({ code: job.error.code, message: `${job.error.message} (job_id ${job.job_id}; next_action: ${job.next_action})` });
      }
      return stillWorking(job, 'Otter is still working on this question');
    } catch (error) {
      // Only a definite answer from the gateway proves that no job exists for this request_id;
      // after an abort or a local timeout the job may exist, so a retry must join it.
      if (typeof error?.status === 'number' && !signal.aborted) pendingAsks.delete(key);
      return errorResult(error);
    }
  });

  server.registerTool('otter_submit', {
    title: 'Submit an Otter task',
    description: 'Queue a task in Otter2API and return its job ID. Allowed parameters ONLY: prompt, context, conversation_key, files, request_id (do not pass effort or reasoning_effort; max reasoning effort is enforced automatically in the browser extension). Up to 4 independent conversations run in parallel, oldest submission first; turns sharing a conversation_key serialize automatically. Resubmitting the same prompt to the same conversation_key while it is still pending returns the existing job (deduplicated: true). Use lowercase agent:project for conversation_key. Attach up to 10 absolute local file paths via files (PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD, <=25 MiB each, 100 MiB total; note Otter enforces ~10 files cumulative per chat across turns — rotate conversation_key with -r2 before exceeding 10). Follow with otter_status.',
    inputSchema: submitSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (submission, ctx) => {
    try {
      return jobResult(await apiRequest('/v1/jobs', submission, ctx.mcpReq.signal));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('otter_status', {
    title: 'Check an Otter task',
    description: 'Return job state, queue_position/blocked_by_conversation/blocking_job_id while queued, observed phase, last_progress_at, result when available, and next_action (wait | review | fetch_thread | resubmit_safe | rotate_chat | check_history). While status is queued or running, keep checking the same job_id with wait_ms up to 25000 per call. phase "recovering" means the turn was sent but the browser stopped watching it (timeout or restart): the gateway is re-reading that exact turn from the Otter chat by itself for up to 45 minutes, so do NOT resubmit. Follow next_action after a failure.',
    inputSchema: statusInputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ job_id, wait_ms }, ctx) => {
    try {
      const query = wait_ms === undefined ? undefined : { wait_ms };
      return jobResult(await apiRequest(`/v1/jobs/${job_id}`, undefined, ctx.mcpReq.signal, query));
    } catch (error) {
      return errorResult(error);
    }
  });
  server.registerTool('otter_fetch_thread', {
    title: 'Read an existing Otter chat',
    description: 'Read a completed answer in an existing Otter chat. Pass only thread_uuid (latest turn) or job_id (matches that job’s exact turn when available, or refuses with otter_not_submitted if never sent) — never pass scope as an input parameter (scope is returned in the response). Runs concurrently without blocking on active generation jobs.',
    inputSchema: fetchThreadSchema,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ job_id, thread_uuid }, ctx) => {
    try {
      const query = job_id ? { job_id } : { thread_uuid };
      return jobResult(await apiRequest('/v1/thread', undefined, ctx.mcpReq.signal, query));
    } catch (error) {
      return errorResult(error);
    }
  });
  return server;
});
