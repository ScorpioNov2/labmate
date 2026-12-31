# Reusable Outbound Proxy & Protocol Translation Module (`proxy/`)

A standalone, zero-dependency Node.js module providing an **Inbound OpenAI-compatible HTTP Router**, **Multi-Provider Protocol Translation Adapters** (Google Gemini, OpenAI, DeepSeek, Zhipu GLM, Groq, OpenRouter), and an **Outbound HTTP/HTTPS CONNECT Tunnel Transport** featuring multi-proxy failover, TLS-over-TLS support, and automatic fallback.

---

## 1. Architecture & Directory Layout (3-Tier Layered Architecture)

The module enforces a strict unidirectional data-flow architecture (**Inbound → Translation → Outbound**) with zero mandatory external runtime dependencies:

```text
proxy/
├── index.js                    # Public API entrypoint exporting router, adapters, transport & config
├── server.js                   # Standalone HTTP server entrypoint with graceful shutdown & /health
├── config.js                   # Unified .env & process.env configuration loader
├── .env.example                # Configuration template
├── package.json                # Package manifest (ESM, Node.js >= 18.17)
├── server/                     # Tier 1 (Inbound): HTTP request reception & local security
│   └── openai-router.js        # Flexible router (*/chat/completions, */models) & CSRF origin guard
├── adapters/                   # Tier 2 (Translation): Upstream provider protocol conversion
│   ├── gemini.js               # Google Gemini HTTP/SSE adapter (429 retry, thoughtSignature, delay)
│   ├── gemini-codec.js         # Pure OpenAI <-> Gemini JSON translation & SSE stream parser
│   └── openai.js               # Zero-copy pass-through adapter for OpenAI-compatible upstreams
├── transport/                  # Tier 3 (Outbound): Network tunneling & proxy failover
│   ├── orchestrator.js         # Multi-proxy failover & auto-fallback coordinator
│   ├── raw-connect-agent.js    # Pure Node.js HTTP/HTTPS CONNECT tunnel (supports TLS-over-TLS)
│   ├── config.js               # Proxy URL/object normalizer (preserves "@" in usernames, IPv6)
│   └── transport-error.js      # Standardized network/proxy error classification & retry metadata
└── test/
    └── proxy.e2e.test.js       # Automated E2E test suite using built-in node:test
```

---

## 2. Quick Start

### Requirements
- **Node.js `>= 18.17`** (relies on native `fetch`, `crypto.randomUUID`, `node:net`, and `node:tls`).
- **Zero `npm install` required:** `https-proxy-agent` is optional; the built-in `RawConnectAgent` handles both plain `http://` and TLS-encrypted `https://` (`TLS-over-TLS`) CONNECT proxies natively.

### Running as a Standalone Service
1. Navigate to `proxy/` and copy the configuration template:
   ```bash
   cd proxy
   cp .env.example .env
   ```
2. Configure your API keys and proxy settings inside `proxy/.env`:
   ```env
   HOST=127.0.0.1
   PORT=8000
   GEMINI_API_KEY=AIzaSy...
   PROXY_MODE=auto
   PROXY_PROTOCOL=https
   PROXY_HOST=your.proxy.host
   PROXY_PORT=443
   PROXY_USER=your_username
   PROXY_PASS=your_password
   ```
3. Start the server (works from either inside `proxy/` or the parent repository root):
   ```bash
   npm start
   # Or from the parent directory:
   node proxy/server.js
   ```

---

## 3. Inbound HTTP Endpoints & Model Routing

Any OpenAI-compatible client (Python/JS `openai` SDK, LangChain, Cline, Chatbox UI) can connect using `http://127.0.0.1:8000/v1` (or `http://127.0.0.1:8000`).

| Method | Accepted Paths | Description |
| :--- | :--- | :--- |
| `POST` | `/v1/chat/completions`<br>`/chat/completions` | Chat completions, SSE streaming, and multi-turn function/tool calling. |
| `GET` | `/v1/models`<br>`/models` | Aggregates available models across all active adapters in OpenAI list format. |
| `GET` | `/health` | Returns service status, active transport mode, proxy count, and loaded adapters. |

### Provider Routing via Model Prefix (`provider/model`)
The inbound router automatically inspects the prefix before `/` in the request's `model` field:
* `"model": "gemini/gemini-2.5-flash"` or unprefixed `"model": "gemini-2.5-flash"` $\rightarrow$ Dispatched to the `gemini` adapter (falling back to `DEFAULT_PROVIDER` when unprefixed).
* `"model": "openai/gpt-4o"` or `"model": "deepseek/deepseek-chat"` $\rightarrow$ Dispatched to the matching adapter registered in `adapters`, automatically stripping the provider prefix before forwarding upstream.
* **Custom Request Headers:**
  * `X-Provider-Search: true` — Enables Google Search grounding on Gemini requests.

---

## 4. Programmatic Integration (Library Mode)

You can also embed the router, adapters, or transport directly into another Node.js application:

```javascript
import http from 'node:http';
import { resolve } from 'node:path';
import {
  loadProxyGatewayConfig,
  createTransportOrchestrator,
  createGeminiAdapter,
  createOpenAIAdapter,
  createOpenAIRouter
} from './proxy/index.js';

// 1. Load configuration from .env and process.env
const cfg = loadProxyGatewayConfig({ envFilePath: resolve('proxy/.env') });

// 2. Initialize outbound transport orchestrator (supports multi-proxy failover)
const transport = createTransportOrchestrator(cfg.transport);

// 3. Register provider adapters
const adapters = {
  gemini: createGeminiAdapter({
    transport,
    ...cfg.adapters.gemini
  })
};

if (cfg.adapters.openai.apiKey) {
  adapters.openai = createOpenAIAdapter({
    name: 'openai',
    transport,
    ...cfg.adapters.openai
  });
}

// 4. Create inbound OpenAI-compatible router and attach to HTTP server
const router = createOpenAIRouter({
  adapters,
  defaultProvider: cfg.adapters.defaultProvider,
  enforceLocalOrigin: cfg.server.enforceLocalOrigin,
  allowedPort: cfg.server.port
});

const server = http.createServer(async (req, res) => {
  const handled = await router.handleRequest(req, res);
  if (!handled) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  }
});

server.listen(cfg.server.port, cfg.server.host, () => {
  console.log(`Proxy gateway listening at http://${cfg.server.host}:${cfg.server.port}`);
});
```

---

## 5. Environment Variable Reference (`proxy/.env`)

### Inbound Server Settings (`server/`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Local bind address for the HTTP server. |
| `PORT` | `8787` | Listening port (`8000` recommended in `.env.example`). |
| `ENFORCE_LOCAL_ORIGIN` | `true` | Blocks cross-origin browser requests (`Sec-Fetch-Site` / `Origin` checks). |
| `DEBUG_PROXY` | `false` | Prints detailed incoming/outgoing payloads and transport errors to stdout. |

### Outbound Proxy Transport Settings (`transport/`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PROXY_MODE` | `auto` | Connection strategy: `auto` (try optional `https-proxy-agent` first, fallback to `raw` on 407/403), `raw` (pure `node:net` + `node:tls`), `agent`, or `off` (direct). |
| `PROXY_URLS` | `""` | Comma-separated list of failover proxies (e.g. `http://p1:8080,https://user@vpn.com:pass@p2:443`). |
| `PROXY_PROTOCOL` | `http` | Protocol scheme to connect to a single proxy (`https` for TLS-over-TLS, or `http`). |
| `PROXY_HOST` | `""` | Hostname or IP address (supports IPv6) of the primary proxy. |
| `PROXY_PORT` | `""` | Port number of the primary proxy (`1` – `65535`). |
| `PROXY_USER` | `""` | Proxy authentication username (preserves literal `@` characters). |
| `PROXY_PASS` | `""` | Proxy authentication password. |
| `PROXY_CONNECT_TIMEOUT_MS` | `30000` | Maximum timeout (ms) for the initial `HTTP CONNECT` handshake. |
| `PROXY_USER_AGENT` | *Chrome 131 UA* | `User-Agent` header sent on both `CONNECT` handshakes and upstream requests. |

### Provider Adapter Settings (`adapters/`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DEFAULT_PROVIDER` | `gemini` | Default adapter key when `model` omits a `provider/` prefix. |
| `GEMINI_API_KEY` | `""` | Google Gemini API key (`x-goog-api-key`). |
| `GEMINI_API_HOST` | `generativelanguage.googleapis.com` | Upstream Google Gemini API hostname. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Fallback Gemini model ID when unspecified or unrecognized. |
| `GEMINI_MAX_OUTPUT_TOKENS` | `65536` | Default `maxOutputTokens` cap sent to Gemini. |
| `MIN_REQUEST_DELAY_MS` | `0` | Minimum turnaround delay (ms) before emitting `tool_calls` (mitigates 429 bursts in rapid agent loops). |
| `OPENAI_API_KEY` | `""` | API key for the OpenAI-compatible pass-through upstream. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Upstream base URL (OpenAI, DeepSeek, Zhipu GLM, Groq, OpenRouter, etc.). |
| `OPENAI_MODEL` | `""` | Default model ID for the OpenAI-compatible adapter. |
| `ANTHROPIC_API_KEY` | `""` | Anthropic API key (`x-api-key`) for Claude models. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com/v1` | Upstream Anthropic Messages API base URL. |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-20250514` | Default Claude model ID when unspecified. |
| `ANTHROPIC_MAX_TOKENS` | `8192` | Required `max_tokens` limit sent to Anthropic `/v1/messages`. |
---

## 6. Testing

The module includes a self-contained End-to-End test suite powered by `node:test` and `node:crypto` (spawning in-memory TLS upstream servers and mock HTTP CONNECT proxies without external network access).

From inside the `proxy/` directory, run:

```bash
node --test
```
