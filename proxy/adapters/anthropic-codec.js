/**
 * @module proxy/adapters/anthropic-codec
 * @description Pure protocol translation helpers between OpenAI Chat Completions
 * and Anthropic Messages API (/v1/messages) including tool calling and SSE streams.
 */

function appendTurn(messages, role, contentBlocks) {
  const last = messages[messages.length - 1];
  if (last && last.role === role) {
    last.content.push(...contentBlocks);
  } else {
    messages.push({ role, content: [...contentBlocks] });
  }
}

function parseDataUrlImage(url) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(String(url || ''));
  if (!match) return null;
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: match[1],
      data: match[2]
    }
  };
}

/**
 * Translate an OpenAI Chat Completions payload into an Anthropic Messages API body.
 */
export function translateOpenAIToAnthropic(body, { defaultModel, defaultMaxTokens = 8192 } = {}) {
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
  const systemBlocks = [];
  const messages = [];

  for (const msg of rawMessages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemBlocks.push({ type: 'text', text: msg.content });
      }
      continue;
    }

    if (msg.role === 'user') {
      const blocks = [];
      if (typeof msg.content === 'string' && msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item.type === 'text' && item.text) {
            blocks.push({ type: 'text', text: item.text });
          } else if (item.type === 'image_url' && item.image_url?.url) {
            const imgBlock = parseDataUrlImage(item.image_url.url);
            if (imgBlock) blocks.push(imgBlock);
          }
        }
      }
      if (blocks.length) appendTurn(messages, 'user', blocks);
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks = [];
      if (typeof msg.content === 'string' && msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let input = {};
          try {
            input = typeof tc.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments || '{}')
              : (tc.function?.arguments || {});
          } catch {
            input = {};
          }
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function?.name,
            input
          });
        }
      }
      if (blocks.length) appendTurn(messages, 'assistant', blocks);
      continue;
    }

    if (msg.role === 'tool') {
      const contentStr = typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content ?? '');
      appendTurn(messages, 'user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: contentStr
      }]);
    }
  }

  const rawModel = String(body?.model || '').replace(/^anthropic\//i, '').trim();
  const model = rawModel || defaultModel;

  const payload = {
    model,
    max_tokens: body?.max_tokens || body?.max_completion_tokens || defaultMaxTokens,
    messages,
    stream: Boolean(body?.stream),
    ...(systemBlocks.length ? { system: systemBlocks } : {})
  };

  // Anthropic rejects requests specifying both temperature and top_p simultaneously
  if (typeof body?.temperature === 'number') {
    payload.temperature = body.temperature;
  } else if (typeof body?.top_p === 'number') {
    payload.top_p = body.top_p;
  }

  if (Array.isArray(body?.tools) && body.tools.length) {
    const tools = body.tools
      .filter((t) => t.type === 'function' && t.function)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        input_schema: t.function.parameters || { type: 'object', properties: {} }
      }));

    if (tools.length) {
      payload.tools = tools;
      if (body.tool_choice === 'required') {
        payload.tool_choice = { type: 'any' };
      } else if (body.tool_choice === 'none') {
        delete payload.tools;
      } else if (typeof body.tool_choice === 'object' && body.tool_choice.function?.name) {
        payload.tool_choice = { type: 'tool', name: body.tool_choice.function.name };
      } else {
        payload.tool_choice = { type: 'auto' };
      }
    }
  }

  return payload;
}

/** Map Anthropic stop_reason to OpenAI finish_reason. */
export function mapAnthropicStopReason(stopReason) {
  if (stopReason === 'tool_use') return 'tool_calls';
  if (stopReason === 'max_tokens') return 'length';
  return 'stop';
}

export function extractAnthropicErrorMessage(rawBody, statusCode) {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed?.error?.message || `HTTP ${statusCode}`;
  } catch {
    return rawBody.slice(0, 300) || `HTTP ${statusCode}`;
  }
}
