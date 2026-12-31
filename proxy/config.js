/**
 * @module proxy/config
 * @description Root configuration loader parsing .env files and process.env into
 * structured settings for the inbound server, provider adapters, and outbound transport.
 */

import { readFileSync, existsSync } from 'node:fs';
import { loadTransportConfigFromEnv } from './transport/config.js';

/**
 * Parse a .env file content into a key-value map without external dependencies.
 * Handles BOM, CRLF/LF line endings, `export` prefixes, quotes, and inline comments.
 */
export function parseDotEnvContent(content) {
  const result = {};
  if (!content) return result;

  const cleanText = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;

  for (const rawLine of cleanText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx === -1) continue;

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = withoutExport.slice(eqIdx + 1).trim();
    if (val[0] === '"' || val[0] === "'") {
      const quote = val[0];
      const endIdx = val.indexOf(quote, 1);
      val = endIdx !== -1 ? val.slice(1, endIdx) : val.slice(1);
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    result[key] = val;
  }

  return result;
}

/**
 * Load complete proxy gateway configuration from an optional .env file and process.env.
 * Values already present in `env` take precedence over `envFilePath` unless `overrideEnv` is true.
 */
export function loadProxyGatewayConfig({ env = process.env, envFilePath, overrideEnv = false } = {}) {
  let mergedEnv = { ...env };

  if (envFilePath && existsSync(envFilePath)) {
    try {
      const fileVars = parseDotEnvContent(readFileSync(envFilePath, 'utf8'));
      mergedEnv = overrideEnv ? { ...mergedEnv, ...fileVars } : { ...fileVars, ...mergedEnv };
    } catch {
      // Ignore unreadable .env file and rely on process.env
    }
  }

  return {
    server: {
      host: mergedEnv.HOST || '127.0.0.1',
      port: Number(mergedEnv.PORT) || 8787,
      enforceLocalOrigin: String(mergedEnv.ENFORCE_LOCAL_ORIGIN || 'true').toLowerCase() !== 'false',
      debugProxy: String(mergedEnv.DEBUG_PROXY || 'false').toLowerCase() === 'true'
    },
    transport: loadTransportConfigFromEnv(mergedEnv),
    adapters: {
      defaultProvider: mergedEnv.DEFAULT_PROVIDER || 'gemini',
      gemini: {
        apiKey: mergedEnv.GEMINI_API_KEY || '',
        apiHost: mergedEnv.GEMINI_API_HOST || 'generativelanguage.googleapis.com',
        defaultModel: mergedEnv.GEMINI_MODEL || 'gemini-2.5-flash',
        defaultMaxTokens: Number(mergedEnv.GEMINI_MAX_OUTPUT_TOKENS) || 65536,
        minToolDelayMs: Number(mergedEnv.MIN_REQUEST_DELAY_MS) || 0
      },
      openai: {
        apiKey: mergedEnv.OPENAI_API_KEY || '',
        baseUrl: mergedEnv.OPENAI_BASE_URL || 'https://api.openai.com/v1',
        defaultModel: mergedEnv.OPENAI_MODEL || ''
      },
      anthropic: {
        apiKey: mergedEnv.ANTHROPIC_API_KEY || '',
        baseUrl: mergedEnv.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1',
        defaultModel: mergedEnv.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
        defaultMaxTokens: Number(mergedEnv.ANTHROPIC_MAX_TOKENS) || 8192
      }
    }
  };
}
