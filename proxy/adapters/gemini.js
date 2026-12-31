/**
 * @module proxy/adapters/gemini
 * @description Google Gemini HTTP/SSE adapter backed by the outbound transport orchestrator.
 */

import { randomUUID } from 'node:crypto';
import {
  createSseParser,
  translateOpenAIToGemini,
  extractGoogleErrorMessage
} from './gemini-codec.js';

const DEFAULT_API_HOST = 'generativelanguage.googleapis.com';
const DEFAULT_RATE_LIMIT_WAIT_SEC = 15;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_SIGNATURE_ENTRIES = 1000;

function normalizeApiHost(host) {
  return String(host || DEFAULT_API_HOST)
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function abortableSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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

function writeJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

/** Create a Gemini adapter instance backed by an outbound transport orchestrator. */
export function createGeminiAdapter(options) {
  const {
    transport,
    apiKey,
    apiHost = DEFAULT_API_HOST,
    defaultModel = 'gemini-2.5-flash',
    defaultMaxTokens = 65536,
    minToolDelayMs = 0,
    onDebugLog
  } = options;

  const baseHost = normalizeApiHost(apiHost);
  const signatureStore = new Map();

  const rememberSignature = (callId, signature) => {
    if (!callId || !signature) return;
    if (signatureStore.size >= MAX_SIGNATURE_ENTRIES) {
      const oldestKey = signatureStore.keys().next().value;
      signatureStore.delete(oldestKey);
    }
    signatureStore.set(callId, signature);
  };

  const buildAuthHeaders = () => (apiKey ? { 'x-goog-api-key': apiKey } : {});

  const resolveTargetModel = (requestedModel) => {
    const raw = String(requestedModel || '').replace(/^gemini\//i, '').trim();
    return /^gemini-/i.test(raw) ? raw : defaultModel;
  };

  const padToolCallDelay = async (startTime, hasToolCall, signal) => {
    if (!hasToolCall || minToolDelayMs <= 0) return;
    const remaining = minToolDelayMs - (Date.now() - startTime);
    if (remaining > 0) await abortableSleep(remaining, signal).catch(() => {});
  };

  async function sendWithRateLimitRetry(url, headers, payloadBody, signal) {
    let upstream;
    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      upstream = await transport.request({
        url,
        method: 'POST',
        headers,
        body: payloadBody,
        signal
      });

      if (upstream.statusCode !== 429 || attempt === MAX_RATE_LIMIT_RETRIES) {
        return upstream;
      }

      const errBody = await readStreamAsText(upstream);
      onDebugLog?.(`WARN: RATE LIMIT 429 (attempt ${attempt + 1})`, errBody);
      const retryMatch = /retry in ([\d.]+)s/i.exec(errBody);
      const waitSec = retryMatch ? Math.ceil(Number(retryMatch[1])) + 1 : DEFAULT_RATE_LIMIT_WAIT_SEC;
      await abortableSleep(waitSec * 1000, signal);
    }
    return upstream;
  }

  async function listModels(signal) {
    const url = `https://${baseHost}/v1beta/models?pageSize=1000`;
    const res = await transport.request({ url, method: 'GET', headers: buildAuthHeaders(), signal });
    const rawBody = await readStreamAsText(res);
    if (res.statusCode !== 200) {
      throw new Error(`Gemini models endpoint returned HTTP ${res.statusCode}: ${rawBody.slice(0, 300)}`);
    }
    const parsed = JSON.parse(rawBody);
    const created = Math.floor(Date.now() / 1000);
    return (parsed.models || [])
      .map((item) => item.name.replace(/^models\//, ''))
      .filter((name) => /^gemini-/i.test(name))
      .map((id) => ({ id, object: 'model', created, owned_by: 'google' }));
  }

  async function handleChatCompletion(req, res, body, extraHeaders = {}) {
    const startTime = Date.now();
    onDebugLog?.('1. INCOMING OPENAI REQUEST', body);

    const stream = Boolean(body?.stream);
    const targetModel = resolveTargetModel(body?.model);
    const enableSearch = String(extraHeaders['x-provider-search'] || '').toLowerCase() === 'true';

    const geminiPayloadObj = translateOpenAIToGemini(body, {
      defaultMaxTokens,
      signatureStore,
      enableSearch
    });
    const payloadStr = JSON.stringify(geminiPayloadObj);
    onDebugLog?.('2. OUTGOING GEMINI PAYLOAD', { targetModel, stream, payload: geminiPayloadObj });

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const url = `https://${baseHost}/v1beta/models/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse`;
    const headers = {
      ...buildAuthHeaders(),
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payloadStr)
    };

    let upstream;
    try {
      upstream = await sendWithRateLimitRetry(url, headers, payloadStr, abortController.signal);
    } catch (err) {
      if (abortController.signal.aborted) return;
      onDebugLog?.('ERROR: TRANSPORT SEND FAILED', { message: err.message, code: err.code });
      writeJson(res, 502, { error: { message: err.message, type: 'transport_error', code: err.code } });
      return;
    }

    if (upstream.statusCode !== 200) {
      const errBody = await readStreamAsText(upstream);
      onDebugLog?.(`ERROR: GEMINI HTTP ${upstream.statusCode}`, errBody);
      writeJson(res, upstream.statusCode || 500, {
        error: {
          message: extractGoogleErrorMessage(errBody, upstream.statusCode),
          type: 'api_error',
          code: upstream.statusCode
        }
      });
      return;
    }

    const chatId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      });

      const writeChunk = (delta, finishReason = null) => {
        if (res.writableEnded || res.destroyed) return;
        const chunk = {
          id: chatId,
          object: 'chat.completion.chunk',
          created,
          model: targetModel,
          choices: [{ index: 0, delta, finish_reason: finishReason }]
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };

      writeChunk({ role: 'assistant', content: '' });
      let toolIndex = 0;
      let hasToolCall = false;

      const parser = createSseParser((raw) => {
        if (!raw || raw === '[DONE]') return;
        let json;
        try { json = JSON.parse(raw); } catch { return; }

        const candidate = json.candidates?.[0];
        for (const part of candidate?.content?.parts || []) {
          if (typeof part.text === 'string' && part.thought !== true && part.text) {
            writeChunk({ content: part.text });
          }
          if (part.functionCall) {
            hasToolCall = true;
            const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            rememberSignature(callId, part.thoughtSignature);
            writeChunk({
              tool_calls: [{
                index: toolIndex++,
                id: callId,
                type: 'function',
                function: {
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args || {})
                }
              }]
            });
          }
        }
        if (candidate?.finishReason) {
          writeChunk({}, hasToolCall ? 'tool_calls' : 'stop');
        }
      });

      upstream.setEncoding('utf8');
      upstream.on('data', parser);
      upstream.on('end', async () => {
        await padToolCallDelay(startTime, hasToolCall, abortController.signal);
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });
      upstream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    let fullText = '';
    const toolCalls = [];
    const parser = createSseParser((raw) => {
      if (!raw || raw === '[DONE]') return;
      let json;
      try { json = JSON.parse(raw); } catch { return; }
      for (const part of json.candidates?.[0]?.content?.parts || []) {
        if (typeof part.text === 'string' && part.thought !== true) fullText += part.text;
        if (part.functionCall) {
          const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          rememberSignature(callId, part.thoughtSignature);
          toolCalls.push({
            id: callId,
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args || {})
            }
          });
        }
      }
    });

    await new Promise((resolve) => {
      upstream.setEncoding('utf8');
      upstream.on('data', parser);
      upstream.on('end', resolve);
      upstream.on('error', resolve);
    });

    await padToolCallDelay(startTime, toolCalls.length > 0, abortController.signal);
    writeJson(res, 200, {
      id: chatId,
      object: 'chat.completion',
      created,
      model: targetModel,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: fullText || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {})
        },
        finish_reason: toolCalls.length ? 'tool_calls' : 'stop'
      }]
    });
  }

  return {
    name: 'gemini',
    listModels,
    handleChatCompletion
  };
}
