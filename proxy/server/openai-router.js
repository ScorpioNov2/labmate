/**
 * @module proxy/server/openai-router
 * @description Inbound HTTP router exposing flexible OpenAI-compatible endpoints
 * (accepting both /v1/chat/completions and /chat/completions, as well as /v1/models
 * and /models) while enforcing local-origin security boundaries.
 */

const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

/**
 * Create an inbound HTTP router that dispatches OpenAI-style requests to configured adapters.
 */
export function createOpenAIRouter(options = {}) {
  const {
    adapters = {},
    defaultProvider = 'gemini',
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    enforceLocalOrigin = true,
    allowedPort
  } = options;

  function isPermittedLocalRequest(req) {
    if (!enforceLocalOrigin) return true;
    const site = req.headers['sec-fetch-site'];
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false;

    if (allowedPort && req.headers.origin) {
      const allowedOrigins = [
        `http://127.0.0.1:${allowedPort}`,
        `http://localhost:${allowedPort}`,
        `http://[::1]:${allowedPort}`
      ];
      if (!allowedOrigins.includes(req.headers.origin)) return false;
    }
    return true;
  }

  function resolveAdapter(modelName) {
    const raw = String(modelName || '');
    const slashIdx = raw.indexOf('/');
    if (slashIdx > 0) {
      const prefix = raw.slice(0, slashIdx).toLowerCase();
      if (adapters[prefix]) return adapters[prefix];
    }
    return adapters[defaultProvider] || Object.values(adapters)[0] || null;
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let settled = false;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        reject(err);
      };

      req.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBodyBytes) {
          req.pause();
          fail(Object.assign(new Error('Request body exceeds size limit.'), {
            status: 413,
            type: 'invalid_request_error'
          }));
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(Object.assign(new Error('Invalid JSON request body.'), {
            status: 400,
            type: 'invalid_request_error'
          }));
        }
      });

      req.on('error', (err) => fail(err));
      req.on('aborted', () => fail(Object.assign(new Error('Request aborted by client.'), { status: 499 })));
    });
  }

  /**
   * Handle an incoming Node.js HTTP request. Returns `true` if matched and handled, `false` otherwise.
   */
  async function handleRequest(req, res, parsedUrl) {
    const pathname = (parsedUrl?.pathname || new URL(req.url, 'http://127.0.0.1').pathname).replace(/\/+$/, '');
    const method = req.method;

    const isChatRoute = method === 'POST' && /(?:^|\/)chat\/completions$/i.test(pathname);
    const isModelsRoute = method === 'GET' && /(?:^|\/)models$/i.test(pathname);

    if (!isChatRoute && !isModelsRoute) return false;

    if (!isPermittedLocalRequest(req)) {
      sendJson(res, 403, {
        error: { message: 'Cross-origin request rejected by local router.', type: 'permission_error' }
      });
      return true;
    }

    try {
      if (isModelsRoute) {
        const abortController = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) abortController.abort();
        });

        const results = await Promise.allSettled(
          Object.values(adapters).map((adapter) => adapter.listModels(abortController.signal))
        );
        const data = results
          .filter((r) => r.status === 'fulfilled')
          .flatMap((r) => r.value);
        sendJson(res, 200, { object: 'list', data });
        return true;
      }

      const body = await readJson(req);
      const adapter = resolveAdapter(body?.model);
      if (!adapter) {
        sendJson(res, 400, {
          error: { message: 'No provider adapter configured for requested model.', type: 'invalid_request_error' }
        });
        return true;
      }

      await adapter.handleChatCompletion(req, res, body, req.headers);
      return true;
    } catch (err) {
      if (res.destroyed || err.status === 499) return true;
      const status = err.status || 500;
      const type = err.type || (status >= 500 ? 'server_error' : 'invalid_request_error');
      sendJson(res, status, { error: { message: err.message || 'Router error.', type } });
      return true;
    }
  }

  return { handleRequest };
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}
