/**
 * @file proxy/server.js
 * @description Standalone HTTP server entrypoint for the proxy service, serving both
 * the Python agent/ and frontend chatbox/ over OpenAI-compatible endpoints.
 */

import http from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadProxyGatewayConfig,
  createTransportOrchestrator,
  createGeminiAdapter,
  createOpenAIAdapter,
  createAnthropicAdapter,
  createOpenAIRouter
} from './index.js';

const SHUTDOWN_TIMEOUT_MS = 10000;
const SERVICE_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_FILE_PATH = resolve(SERVICE_DIR, '.env');

if (!existsSync(ENV_FILE_PATH)) {
  console.warn(`[proxy] Warning: ${ENV_FILE_PATH} not found. Copy .env.example to .env and configure your keys.`);
}

// 1. Load unified configuration strictly from proxy/.env
const cfg = loadProxyGatewayConfig({ envFilePath: ENV_FILE_PATH, overrideEnv: true });

// 2. Initialize outbound proxy transport orchestrator
const transport = createTransportOrchestrator(cfg.transport);

// 3. Register configured AI provider adapters
const adapters = {};

if (cfg.adapters.gemini.apiKey) {
  adapters.gemini = createGeminiAdapter({
    transport,
    ...cfg.adapters.gemini,
    onDebugLog: cfg.server.debugProxy
      ? (stage, data) => console.debug(`[Proxy:${stage}]`, JSON.stringify(data))
      : undefined
  });
}

if (cfg.adapters.openai.apiKey) {
  adapters.openai = createOpenAIAdapter({
    name: 'openai',
    transport,
    ...cfg.adapters.openai
  });
}

if (cfg.adapters.anthropic?.apiKey) {
  adapters.anthropic = createAnthropicAdapter({
    transport,
    ...cfg.adapters.anthropic
  });
}

// 4. Create inbound OpenAI-compatible router
const proxyRouter = createOpenAIRouter({
  adapters,
  defaultProvider: cfg.adapters.defaultProvider,
  enforceLocalOrigin: cfg.server.enforceLocalOrigin,
  allowedPort: cfg.server.port
});

// 5. Create standalone HTTP server for the proxy service
const server = http.createServer(async (req, res) => {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'Malformed request URL', type: 'invalid_request_error' } }));
    return;
  }

  // Delegate AI endpoints (/v1/chat/completions, /chat/completions, /v1/models, /models)
  const handledByProxy = await proxyRouter.handleRequest(req, res, parsedUrl);
  if (handledByProxy) return;

  // Health-check endpoint for service monitoring
  if (req.method === 'GET' && parsedUrl.pathname === '/health') {
    const payload = JSON.stringify({
      status: 'ok',
      service: 'proxy',
      proxyMode: transport.mode,
      activeProxies: transport.providers.length,
      providers: Object.keys(adapters)
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload)
    });
    res.end(payload);
    return;
  }

  const notFound = JSON.stringify({ error: { message: 'Route not found', type: 'not_found' } });
  res.writeHead(404, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(notFound)
  });
  res.end(notFound);
});

// Disable default 5-minute request timeout to allow long-running SSE streams
server.requestTimeout = 0;
server.headersTimeout = 60000;

server.listen(cfg.server.port, cfg.server.host, () => {
  console.log(`[proxy] Server listening on http://${cfg.server.host}:${cfg.server.port}`);
  console.log(`[proxy] Config: ${existsSync(ENV_FILE_PATH) ? ENV_FILE_PATH : 'process.env fallback'}`);
  console.log(`[proxy] Mode: ${transport.mode} (${transport.providers.length} proxy configured)`);
  console.log(`[proxy] Active adapters: ${Object.keys(adapters).join(', ') || 'none'}`);
});

// 6. Graceful shutdown handler
let isShuttingDown = false;

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[proxy] Received ${signal}. Shutting down gracefully...`);

  // Force exit if active SSE streams do not finish within timeout
  const forceTimer = setTimeout(() => {
    console.warn('[proxy] Shutdown timed out; forcing remaining connections closed.');
    server.closeAllConnections?.();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref();

  // Close idle Keep-Alive connections immediately while letting active requests finish
  server.closeIdleConnections?.();
  server.close((err) => {
    clearTimeout(forceTimer);
    if (err) {
      console.error('[proxy] Error during server close:', err);
      process.exit(1);
    }
    console.log('[proxy] HTTP server closed cleanly.');
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
