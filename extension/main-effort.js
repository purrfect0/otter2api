// MAIN-world bootstrap: unconditionally enforce reasoning_effort='max', expose query UUID, and track chat file uploads.
(() => {
  if (window.__otter2apiMaxEffort) return;
  window.__otter2apiMaxEffort = true;

  const MESSAGE_TARGET = /^\/forward\/api\/v1\/chat\/session\/[^/]+\/message$/;
  const FILES_CREATE_TARGET = /^\/forward\/api\/v1\/files$/;
  const FILE_STATUS_TARGET = /^\/forward\/api\/v1\/files\/([^/]+)$/;
  const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  const original = window.fetch;
  const uploads = (window.__otter2apiUploads = Object.create(null));
  const aliases = Object.create(null);

  function normalizeUploadStatus(raw) {
    const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (s === 'ready' || s === 'success' || s === 'completed') return 'ready';
    if (s === 'error' || s === 'failed' || s === 'virus_detected') return 'error';
    if (s === 'deleted') return 'deleted';
    if (s === 'uploading' || s === 'processing' || s === 'pending' || s === 'importing' || !s) return 'processing';
    return 'unknown';
  }

  function isTerminalUploadStatus(status) {
    return status === 'ready' || status === 'error' || status === 'deleted';
  }

  function resetIfRequested() {
    if (document.documentElement?.hasAttribute?.('data-otter2api-uploads-reset')) {
      for (const key of Object.keys(uploads)) delete uploads[key];
      for (const key of Object.keys(aliases)) delete aliases[key];
      document.documentElement.removeAttribute?.('data-otter2api-uploads-reset');
      document.documentElement.removeAttribute?.('data-otter2api-uploads');
    }
  }

  function publishUploads() {
    try {
      document.documentElement?.setAttribute('data-otter2api-uploads', JSON.stringify(Object.values(uploads)));
    } catch {
      // ignore DOM serialization issues
    }
  }

  function recordUpload(rawId, rawStatus, extra = null) {
    if (typeof rawId !== 'string' || !rawId) return;
    const id = aliases[rawId] ?? rawId;
    const nextStatus = normalizeUploadStatus(rawStatus);
    const prev = uploads[id];
    const status = prev && isTerminalUploadStatus(prev.status) && !isTerminalUploadStatus(nextStatus)
      ? prev.status
      : nextStatus;
    uploads[id] = { ...(prev ?? {}), ...(extra ?? {}), id, status };
    publishUploads();
  }

  window.fetch = function (input, init) {
    let interceptMessage = false;
    let fileTrack = null;
    try {
      resetIfRequested();
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const address = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      const url = address ? new URL(address, window.location.href) : null;
      if (url && url.origin === window.location.origin) {
        if (method === 'POST' && MESSAGE_TARGET.test(url.pathname) && typeof init?.body === 'string') {
          const body = JSON.parse(init.body);
          if (body && typeof body === 'object' && !Array.isArray(body)) {
            body.reasoning_effort = 'max';
            init = { ...init, body: JSON.stringify(body) };
            document.documentElement?.removeAttribute('data-otter2api-query-uuid');
            interceptMessage = true;
          }
        } else if (method === 'POST' && FILES_CREATE_TARGET.test(url.pathname)) {
          fileTrack = { kind: 'create' };
        } else if (method === 'GET') {
          const matched = FILE_STATUS_TARGET.exec(url.pathname);
          if (matched) fileTrack = { kind: 'poll', fileId: decodeURIComponent(matched[1]) };
        }
      }
    } catch {
      // a malformed body must never break the request
    }
    const pending = original.call(this, input, init);
    if (interceptMessage && pending && typeof pending.then === 'function') {
      void pending.then(async res => {
        try {
          const data = await res.clone().json();
          const uuid = data?.message?.uuid ??
            data?.query_message_uuid ??
            data?.chat_message?.uuid ??
            data?.chat_message_uuid ??
            data?.user_message?.uuid ??
            data?.data?.message?.uuid;
          if (typeof uuid === 'string' && UUID.test(uuid)) {
            document.documentElement?.setAttribute('data-otter2api-query-uuid', uuid.toLowerCase());
          }
        } catch {
          // non-JSON or opaque responses leave DOM query UUID unset
        }
      }).catch(() => {});
    }
    if (fileTrack && pending && typeof pending.then === 'function') {
      void pending.then(async res => {
        try {
          resetIfRequested();
          if (fileTrack.kind === 'create') {
            if (!res.ok) {
              uploads[`err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`] = {
                status: 'error', httpStatus: res.status,
              };
              publishUploads();
              return;
            }
            const data = await res.clone().json();
            const fileId = data?.file_id ?? data?.id;
            const sourceFileId = data?.source_file_id;
            if (typeof fileId === 'string' && fileId) {
              if (typeof sourceFileId === 'string' && sourceFileId && sourceFileId !== fileId) {
                aliases[sourceFileId] = fileId;
                if (uploads[sourceFileId]) {
                  const existing = uploads[sourceFileId];
                  delete uploads[sourceFileId];
                  const current = uploads[fileId];
                  const mergedStatus = current && isTerminalUploadStatus(current.status)
                    ? current.status
                    : existing.status;
                  uploads[fileId] = { ...existing, ...(current ?? {}), id: fileId, status: mergedStatus };
                }
              }
              recordUpload(fileId, data?.status ?? 'uploading');
            }
          } else if (fileTrack.kind === 'poll') {
            if (res.status === 404) {
              recordUpload(fileTrack.fileId, 'deleted');
              return;
            }
            if (!res.ok) return;
            const data = await res.clone().json();
            if (typeof data?.status === 'string') {
              recordUpload(fileTrack.fileId, data.status);
            }
          }
        } catch {
          // ignore non-JSON responses
        }
      }).catch(() => {});
    }
    return pending;
  };

  const OriginalWebSocket = window.WebSocket;
  if (typeof OriginalWebSocket === 'function') {
    class TrackedWebSocket extends OriginalWebSocket {
      constructor(url, protocols) {
        if (arguments.length > 1) {
          super(url, protocols);
        } else {
          super(url);
        }
        try {
          const wsUrl = new URL(String(url), window.location.href);
          if (wsUrl.hostname === 'otter.ai' || wsUrl.hostname.endsWith('.otter.ai')) {
            this.addEventListener?.('message', event => {
              try {
                if (typeof event?.data !== 'string' || !event.data.includes('file_import')) return;
                const msg = JSON.parse(event.data);
                const eventType = msg?.type ?? msg?.event ?? msg?.message_type;
                if (eventType !== 'file_import') return;
                const payload = msg?.message ?? msg?.data ?? msg;
                const fileId = payload?.file_id ?? payload?.source_file_id ?? payload?.id;
                const status = payload?.status ?? msg?.status;
                if (typeof fileId === 'string' && fileId && typeof status === 'string' && status) {
                  resetIfRequested();
                  recordUpload(fileId, status);
                }
              } catch {
                // ignore malformed WS frames
              }
            });
          }
        } catch {
          // ignore invalid WS URL or listener setup errors
        }
      }
    }
    window.WebSocket = TrackedWebSocket;
  }
})();
