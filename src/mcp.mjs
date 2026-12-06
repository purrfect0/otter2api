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
    description: 'Delegate a task to the signed-in Otter AI Chat and return its answer. The prompt, supplied context, and optional attached local files (up to 10 PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD files, <=25 MiB each) are sent to Otter. Pass accessible Google Docs URLs when the task uses documents.',
    inputSchema: taskSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ prompt, google_docs, drive_files, files, context }, ctx) => {
    try {
      const completion = await apiRequest('/v1/chat/completions', {
        model: MODEL,
        messages: [{ role: 'user', content: prompt }],
        google_docs,
        drive_files,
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
    description: 'Queue a task in Otter2API and return its job ID. Up to 4 independent conversations run in parallel; turns sharing a conversation_key serialize automatically without blocking other agents. Use a stable conversation_key in agent:project format for all turns in a shared project chat, or omit it for an isolated chat. Supply accessible source links or up to 10 absolute local file paths via files (PNG/JPG/JPEG/WEBP/PDF/DOCX/PPTX/XLSX/CSV/TXT/MD, <=25 MiB each, 100 MiB total — ideal for screenshots and big diffs). Use a different request_id for each logical task and reuse it only to retry that exact submission. Follow that job with otter_status. A background job can run for up to 15 minutes (up to 7 minutes without visible DOM changes while actively streaming, otherwise 3 minutes) plus a final check.',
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
    description: 'Return job state, queue_position/blocked_by_conversation while queued, observed phase, last_progress_at, and result when available. While queued or running, keep checking the same job_id. Use wait_ms up to 25000 per call. After timeout, call otter_fetch_thread to inspect the latest answer in the associated chat before submitting again.',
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
