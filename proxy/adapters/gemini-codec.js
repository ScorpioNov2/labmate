/**
 * @module proxy/adapters/gemini-codec
 * @description Pure protocol translation helpers between OpenAI Chat Completions and Google Gemini API.
 */

/** Parse Server-Sent Events (SSE) stream chunks into discrete event payloads. */
export function createSseParser(onData) {
  let buffer = '';
  let eventName = '';
  let dataLines = [];

  const dispatch = () => {
    if (dataLines.length) onData(dataLines.join('\n'), eventName);
    eventName = '';
    dataLines = [];
  };

  return (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line === '') {
        dispatch();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      } else if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      }
    }
  };
}

/** Recursively strip JSON Schema fields unsupported by Gemini functionDeclarations. */
export function sanitizeToolSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeToolSchema);
  const cleaned = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties' || key === 'default') continue;
    cleaned[key] = sanitizeToolSchema(value);
  }
  return cleaned;
}

function appendTurn(contents, role, parts) {
  const last = contents[contents.length - 1];
  if (last && last.role === role) last.parts.push(...parts);
  else contents.push({ role, parts });
}

function resolveToolNameByCallId(messages, callId) {
  if (!callId) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const toolCall = messages[i]?.tool_calls?.find((item) => item.id === callId);
    if (toolCall?.function?.name) return toolCall.function.name;
  }
  return null;
}

/** Translate an OpenAI Chat Completions payload into a Gemini generateContent body. */
export function translateOpenAIToGemini(body, { defaultMaxTokens, signatureStore, enableSearch = false } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemParts = [];
  const contents = [];

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemParts.push({ text: msg.content });
      }
      continue;
    }

    if (msg.role === 'user') {
      const parts = [];
      if (typeof msg.content === 'string' && msg.content) {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item.type === 'text' && item.text) parts.push({ text: item.text });
        }
      }
      if (parts.length) appendTurn(contents, 'user', parts);
      continue;
    }

    if (msg.role === 'assistant') {
      const parts = [];
      if (typeof msg.content === 'string' && msg.content) {
        parts.push({ text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let args = {};
          try {
            args = typeof tc.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments || '{}')
              : (tc.function?.arguments || {});
          } catch {
            args = {};
          }
          const part = {
            functionCall: {
              name: tc.function?.name,
              args
            }
          };
          const sig = tc.id && signatureStore ? signatureStore.get(tc.id) : null;
          if (sig) part.thoughtSignature = sig;
          parts.push(part);
        }
      }
      if (parts.length) appendTurn(contents, 'model', parts);
      continue;
    }

    if (msg.role === 'tool') {
      let responseObj;
      try {
        responseObj = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
        if (typeof responseObj !== 'object' || responseObj === null || Array.isArray(responseObj)) {
          responseObj = { result: responseObj };
        }
      } catch {
        responseObj = { result: String(msg.content ?? '') };
      }
      const toolName = msg.name || resolveToolNameByCallId(messages, msg.tool_call_id) || 'tool_response';
      appendTurn(contents, 'user', [{
        functionResponse: {
          name: toolName,
          response: responseObj
        }
      }]);
    }
  }

  const tools = [];
  if (Array.isArray(body?.tools) && body.tools.length) {
    const declarations = body.tools
      .filter((tool) => tool.type === 'function' && tool.function)
      .map((tool) => ({
        name: tool.function.name,
        description: tool.function.description || '',
        ...(tool.function.parameters ? { parameters: sanitizeToolSchema(tool.function.parameters) } : {})
      }));
    if (declarations.length) tools.push({ functionDeclarations: declarations });
  }
  if (enableSearch) {
    tools.push({ googleSearch: {} });
  }

  const generationConfig = {};
  const maxTokens = body?.max_tokens || body?.max_completion_tokens || defaultMaxTokens;
  if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
  if (typeof body?.temperature === 'number') generationConfig.temperature = body.temperature;
  if (typeof body?.top_p === 'number') generationConfig.top_p = body.top_p;

  const payload = {
    contents,
    generationConfig,
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    ...(tools.length ? { tools } : {})
  };

  if (body?.tool_choice && Array.isArray(body?.tools) && body.tools.length) {
    if (body.tool_choice === 'none') {
      payload.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (body.tool_choice === 'required') {
      payload.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (typeof body.tool_choice === 'object' && body.tool_choice.function?.name) {
      payload.toolConfig = {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [body.tool_choice.function.name]
        }
      };
    }
  }

  return payload;
}

export function extractGoogleErrorMessage(rawBody, statusCode) {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed?.error?.message || `HTTP ${statusCode}`;
  } catch {
    return rawBody.slice(0, 300) || `HTTP ${statusCode}`;
  }
}
