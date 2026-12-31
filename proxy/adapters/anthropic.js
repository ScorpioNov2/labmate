/**
 * @module proxy/adapters/anthropic
 * @description Anthropic Claude HTTP/SSE adapter backed by the outbound transport orchestrator.
 */

import { randomUUID } from 'node:crypto';
import { createSseParser } from './gemini-codec.js';
import {
  translateOpenAIToAnthropic,
  mapAnthropicStopReason,
  extractAnthropicErrorMessage
} from './anthropic-codec.js';

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const ANTHROPIC_API_VERSION = '2023-06-01';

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

/**
 * Create an Anthropic Claude adapter instance backed by an outbound transport orchestrator.
 */
export function createAnthropicAdapter(options) {
  const {
    transport,
    apiKey,
    baseUrl = DEFAULT_ANTHROPIC_BASE_URL,
    defaultModel = 'claude-sonnet-4-20250514',
    defaultMaxTokens = 8192,
    onDebugLog
  } = options;

  const normalizedBase = baseUrl.replace(/\/+$/, '');

  function buildAuthHeaders(incomingAuth) {
    const key = apiKey || String(incomingAuth || '').replace(/^Bearer\s+/i, '').trim();
    return {
      ...(key ? { 'x-api-key': key } : {}),
      'anthropic-version': ANTHROPIC_API_VERSION
    };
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
      throw new Error(`Anthropic models endpoint returned HTTP ${res.statusCode}`);
    }
    const parsed = JSON.parse(rawBody);
    const created = Math.floor(Date.now() / 1000);
    return (parsed.data || []).map((item) => ({
      id: item.id,
      object: 'model',
      created,
      owned_by: 'anthropic'
    }));
  }

  async function handleChatCompletion(req, res, body, extraHeaders = {}) {
    onDebugLog?.('1. INCOMING OPENAI REQUEST', body);

    const stream = Boolean(body?.stream);
    const anthropicPayload = translateOpenAIToAnthropic(body, { defaultModel, defaultMaxTokens });
    const payloadStr = JSON.stringify(anthropicPayload);
    onDebugLog?.('2. OUTGOING ANTHROPIC PAYLOAD', anthropicPayload);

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
        url: `${normalizedBase}/messages`,
        method: 'POST',
        headers: {
          ...buildAuthHeaders(extraHeaders.authorization),
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr)
        },
        body: payloadStr,
        signal: abortController.signal
      });
    } catch (err) {
      if (abortController.signal.aborted) return;
      onDebugLog?.('ERROR: TRANSPORT SEND FAILED', { message: err.message, code: err.code });
      writeJson(res, 502, { error: { message: err.message, type: 'transport_error', code: err.code } });
      return;
    }

    if (upstream.statusCode !== 200) {
      const errBody = await readStreamAsText(upstream);
      onDebugLog?.(`ERROR: ANTHROPIC HTTP ${upstream.statusCode}`, errBody);
      writeJson(res, upstream.statusCode || 500, {
        error: {
          message: extractAnthropicErrorMessage(errBody, upstream.statusCode),
          type: 'api_error',
          code: upstream.statusCode
        }
      });
      return;
    }

    const chatId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!stream) {
      const rawBody = await readStreamAsText(upstream);
      let data;
      try {
        data = JSON.parse(rawBody);
      } catch {
        writeJson(res, 502, { error: { message: 'Invalid JSON response from Anthropic upstream.', type: 'api_error' } });
        return;
      }

      let fullText = '';
      const toolCalls = [];

      for (const block of data.content || []) {
        if (block.type === 'text' && block.text) fullText += block.text;
        if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {})
            }
          });
        }
      }

      writeJson(res, 200, {
        id: chatId,
        object: 'chat.completion',
        created,
        model: data.model || anthropicPayload.model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: fullText || null,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {})
          },
          finish_reason: mapAnthropicStopReason(data.stop_reason)
        }]
      });
      return;
    }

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
        model: anthropicPayload.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    writeChunk({ role: 'assistant', content: '' });
    let toolIndex = -1;

    const parser = createSseParser((raw, eventName) => {
      if (!raw || eventName === 'ping') return;
      let evt;
      try { evt = JSON.parse(raw); } catch { return; }

      if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
        toolIndex += 1;
        writeChunk({
          tool_calls: [{
            index: toolIndex,
            id: evt.content_block.id,
            type: 'function',
            function: {
              name: evt.content_block.name,
              arguments: ''
            }
          }]
        });
      } else if (evt.type === 'content_block_delta') {
        if (evt.delta?.type === 'text_delta' && evt.delta.text) {
          writeChunk({ content: evt.delta.text });
        } else if (evt.delta?.type === 'input_json_delta' && evt.delta.partial_json) {
          writeChunk({
            tool_calls: [{
              index: Math.max(0, toolIndex),
              function: { arguments: evt.delta.partial_json }
            }]
          });
        }
      } else if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
        writeChunk({}, mapAnthropicStopReason(evt.delta.stop_reason));
      }
    });

    upstream.setEncoding('utf8');
    upstream.on('data', parser);
    upstream.on('end', () => {
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });
    upstream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
  }

  return {
    name: 'anthropic',
    listModels,
    handleChatCompletion
  };
}
