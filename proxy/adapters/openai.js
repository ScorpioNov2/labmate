/**
 * @module proxy/adapters/openai
 * @description Pass-through adapter for OpenAI-compatible upstream providers (OpenAI,
 * DeepSeek, Zhipu GLM, Groq, OpenRouter) routed through the outbound proxy transport.
 */

import { pipeline } from 'node:stream/promises';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

/**
 * Create an OpenAI-compatible pass-through adapter.
 */
export function createOpenAIAdapter(options) {
  const {
    name = 'openai',
    transport,
    apiKey,
    baseUrl = DEFAULT_OPENAI_BASE_URL,
    defaultModel
  } = options;

  const normalizedBase = baseUrl.replace(/\/+$/, '');

  function buildAuthHeaders(incomingAuthHeader) {
    if (apiKey) return { Authorization: `Bearer ${apiKey}` };
    if (incomingAuthHeader) return { Authorization: incomingAuthHeader };
    return {};
  }

  function stripProviderPrefix(modelName) {
    const raw = String(modelName || '');
    const prefix = `${name.toLowerCase()}/`;
    const stripped = raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw;
    return stripped.trim() || defaultModel || '';
  }

  async function listModels(signal) {
    const res = await transport.request({
      url: `${normalizedBase}/models`,
      method: 'GET',
      headers: buildAuthHeaders(),
      signal
    });
    const rawBody = await readStreamAsText(res);
    if (res.statusCode !== 200) {
      throw new Error(`Upstream ${name} models endpoint returned HTTP ${res.statusCode}`);
    }
    const parsed = JSON.parse(rawBody);
    return Array.isArray(parsed?.data) ? parsed.data : [];
  }

  async function handleChatCompletion(req, res, body, extraHeaders = {}) {
    const targetModel = stripProviderPrefix(body?.model);
    const outgoingPayload = targetModel ? { ...body, model: targetModel } : body;
    const outgoingBody = JSON.stringify(outgoingPayload);

    const abortController = new AbortController();
    let upstream = null;

    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
        upstream?.destroy();
      }
    });

    try {
      upstream = await transport.request({
        url: `${normalizedBase}/chat/completions`,
        method: 'POST',
        headers: {
          ...buildAuthHeaders(extraHeaders.authorization),
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(outgoingBody)
        },
        body: outgoingBody,
        signal: abortController.signal
      });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        const msg = JSON.stringify({ error: { message: err.message, type: 'transport_error', code: err.code } });
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(msg)
        });
        res.end(msg);
      }
      return;
    }

    const forwardHeaders = {
      'Content-Type': upstream.headers['content-type'] || 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform'
    };
    if (upstream.headers['content-length']) {
      forwardHeaders['Content-Length'] = upstream.headers['content-length'];
    }
    if (upstream.headers['content-encoding']) {
      forwardHeaders['Content-Encoding'] = upstream.headers['content-encoding'];
    }

    res.writeHead(upstream.statusCode || 502, forwardHeaders);

    try {
      await pipeline(upstream, res);
    } catch {
      // Ignore premature close / stream abort errors after headers are sent
      if (!upstream.destroyed) upstream.destroy();
      if (!res.writableEnded) res.end();
    }
  }

  return {
    name,
    listModels,
    handleChatCompletion
  };
}

function readStreamAsText(stream, maxBytes = 1024 * 1024) {
  return new Promise((resolve) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { if (data.length < maxBytes) data += chunk; });
    stream.on('end', () => resolve(data));
    stream.on('error', () => resolve(data));
  });
}
