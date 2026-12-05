// MAIN-world bootstrap: unconditionally enforce reasoning_effort='max' and expose query UUID.
(() => {
  if (window.__otter2apiMaxEffort) return;
  window.__otter2apiMaxEffort = true;

  const TARGET = /^\/forward\/api\/v1\/chat\/session\/[^/]+\/message$/;
  const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  const original = window.fetch;

  window.fetch = function (input, init) {
    let intercept = false;
    try {
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST' && typeof init?.body === 'string') {
        const address = typeof input === 'string' ? input : input?.url;
        const url = new URL(address, window.location.href);
        if (url.origin === window.location.origin && TARGET.test(url.pathname)) {
          const body = JSON.parse(init.body);
          if (body && typeof body === 'object' && !Array.isArray(body)) {
            body.reasoning_effort = 'max';
            init = { ...init, body: JSON.stringify(body) };
            document.documentElement?.removeAttribute('data-otter2api-query-uuid');
            intercept = true;
          }
        }
      }
    } catch {
      // a malformed body must never break the request
    }
    const pending = original.call(this, input, init);
    if (intercept && pending && typeof pending.then === 'function') {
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
    return pending;
  };
})();
