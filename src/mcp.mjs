import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { fetchThreadSchema, MODEL, statusInputSchema, submitSchema, taskSchema, VERSION } from './contract.mjs';
import { apiRequest } from './local.mjs';

function errorResult(error) {
  const message = error.code ? `${error.code}: ${error.message}` : error.message;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function jobResult(job) {
  return { structuredContent: job, content: [{ type: 'text', text: JSON.stringify(job) }] };
}

serveStdio(() => {
  const server = new McpServer({ name: 'otter2api', version: VERSION });
  server.registerTool('otter_ask', {
    title: 'Ask Otter AI',
    description: 'Delegate a task to the signed-in Otter AI Chat and return its answer. Allowed fields: prompt, files, context (do not pass effort/reasoning_effort; max reasoning effort is enforced automatically). Attach up to 10 local files (PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD, <=25 MiB each / 100 MiB total).',
    inputSchema: taskSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ prompt, files, context }, ctx) => {
    try {
      const completion = await apiRequest('/v1/chat/completions', {
        model: MODEL,
        messages: [{ role: 'user', content: prompt }],
        files,
        context,
      }, ctx.mcpReq.signal);
      const answer = completion.choices[0].message.content;
      const url = completion.otter_thread_url;
      return { content: [{ type: 'text', text: url ? `${answer}\n\nOtter chat: ${url}` : answer }] };
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('otter_submit', {
    title: 'Submit an Otter task',
    description: 'Queue a task in Otter2API and return its job ID. Allowed parameters ONLY: prompt, context, conversation_key, files, request_id (do not pass effort or reasoning_effort; max reasoning effort is enforced automatically in the browser extension). Up to 4 independent conversations run in parallel; turns sharing a conversation_key serialize automatically. Use lowercase agent:project for conversation_key. Attach up to 10 absolute local file paths via files (PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD, <=25 MiB each, 100 MiB total; note Otter enforces ~10 files cumulative per chat across turns — rotate conversation_key with -r2 before exceeding 10). Follow with otter_status.',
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
    description: 'Return job state, queue_position/blocked_by_conversation/blocking_job_id while queued (when blocked_by_conversation is true, inspect blocking_job_id before assuming the earlier turn vanished), observed phase, last_progress_at, and result when available. While queued or running, keep checking the same job_id. Use wait_ms up to 25000 per call. After timeout, call otter_fetch_thread to inspect the latest answer in the associated chat before submitting again.',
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
