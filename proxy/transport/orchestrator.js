/**
 * @module proxy/transport/orchestrator
 * @description Outbound HTTPS transport orchestrator supporting multi-provider failover
 * and automatic fallback from third-party proxy agents to raw CONNECT tunnels.
 */

import { request as httpsRequest } from 'node:https';
import { TransportError, describeNetworkError } from './transport-error.js';
import {
  DEFAULT_BROWSER_USER_AGENT,
  buildProxyAuthHeader,
  buildProxyUrl,
  normalizeProxyConfig
} from './config.js';
import { RawConnectAgent } from './raw-connect-agent.js';

const VALID_MODES = new Set(['auto', 'agent', 'raw', 'off']);
const TLS_ERROR_PATTERN = /cert|tls|ssl|unable_to_verify|unable_to_get_issuer/i;

let cachedAgentClassPromise = null;

/** Lazily resolve optional https-proxy-agent dependency once per process without crashing if absent. */
function loadOptionalProxyAgentClass() {
  if (!cachedAgentClassPromise) {
    cachedAgentClassPromise = import('https-proxy-agent')
      .then((mod) => mod.HttpsProxyAgent || null)
      .catch(() => null);
  }
  return cachedAgentClassPromise;
}

/**
 * Create an outbound HTTPS transport orchestrator supporting multi-provider failover
 * and automatic fallback from third-party agent to raw CONNECT tunnel.
 */
export function createTransportOrchestrator(options = {}) {
  const rawList = Array.isArray(options.proxies)
    ? options.proxies
    : options.proxy
      ? [options.proxy]
      : [];

  const providers = rawList.map(normalizeProxyConfig).filter(Boolean);
  const requestedMode = String(options.mode || 'auto').toLowerCase();
  const mode = !providers.length
    ? 'off'
    : (VALID_MODES.has(requestedMode) ? requestedMode : 'auto');

  const userAgent = options.userAgent || DEFAULT_BROWSER_USER_AGENT;

  const runners = providers.map((proxy) => ({
    proxy,
    libAgent: undefined, // undefined = not resolved yet, null = unavailable
    rawAgent: (mode === 'auto' || mode === 'raw')
      ? new RawConnectAgent(proxy, { connectTimeoutMs: options.connectTimeoutMs, userAgent })
      : null
  }));

  async function ensureLibAgent(runner) {
    if (runner.libAgent !== undefined) return runner.libAgent;
    const AgentClass = await loadOptionalProxyAgentClass();
    if (!AgentClass) {
      runner.libAgent = null;
      return null;
    }
    if (runner.libAgent === undefined) {
      const connectHeaders = { 'User-Agent': userAgent };
      const auth = buildProxyAuthHeader(runner.proxy);
      if (auth) connectHeaders['Proxy-Authorization'] = auth;
      runner.libAgent = new AgentClass(buildProxyUrl(runner.proxy), { headers: connectHeaders });
    }
    return runner.libAgent;
  }

  const executeAttempt = ({ url, method = 'GET', headers = {}, body, signal, timeoutMs }, agent, label) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      return Promise.reject(new TransportError('NETWORK', `${label}: Invalid target URL "${url}"`, { cause: err }));
    }

    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        agent: agent || undefined,
        headers: { 'User-Agent': userAgent, ...headers }
      }, resolve);

      if (timeoutMs) {
        req.setTimeout(timeoutMs, () => {
          req.destroy(new TransportError('TIMEOUT', `${label}: Upstream response timed out after ${timeoutMs}ms.`));
        });
      }

      req.on('error', (err) => {
        if (signal?.aborted) {
          reject(new TransportError('ABORTED', 'Request aborted by caller.'));
          return;
        }
        if (err instanceof TransportError) {
          if (!err.message.startsWith(label)) err.message = `${label}: ${err.message}`;
          reject(err);
          return;
        }
        const code = TLS_ERROR_PATTERN.test(err?.code || '') ? 'TLS' : 'NETWORK';
        reject(new TransportError(code, `${label}: ${describeNetworkError(err)}`, { cause: err }));
      });

      if (signal) {
        const onAbort = () => req.destroy(new TransportError('ABORTED', 'Request aborted by caller.'));
        if (signal.aborted) {
          req.destroy(new TransportError('ABORTED', 'Request aborted by caller.'));
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
          req.on('close', () => signal.removeEventListener('abort', onAbort));
        }
      }

      req.end(body);
    });
  };

  async function sendWithRunner(runner, reqOptions) {
    const { onFallback } = reqOptions;
    const tag = `${runner.proxy.host}:${runner.proxy.port}`;

    if (mode === 'raw') return executeAttempt(reqOptions, runner.rawAgent, `proxy(${tag}/raw)`);

    const libAgent = await ensureLibAgent(runner);

    if (mode === 'agent') {
      if (!libAgent) {
        throw new TransportError('PROXY_CONNECT', 'https-proxy-agent is not installed; install it or use mode="raw".');
      }
      return executeAttempt(reqOptions, libAgent, `proxy(${tag}/agent)`);
    }

    // Auto mode: if optional library is missing, seamlessly use RawConnectAgent
    if (!libAgent) {
      return executeAttempt(reqOptions, runner.rawAgent, `proxy(${tag}/raw)`);
    }

    let firstError = null;
    let firstResponse = null;
    try {
      firstResponse = await executeAttempt(reqOptions, libAgent, `proxy(${tag}/agent)`);
    } catch (err) {
      if (err.code === 'ABORTED') throw err;
      firstError = err;
    }

    const tunnelRejected = firstResponse && (firstResponse.statusCode === 407 || firstResponse.statusCode === 403);
    const shouldFallback = firstError
      ? firstError.code !== 'TLS'
      : (tunnelRejected && !reqOptions.signal?.aborted);

    if (!shouldFallback) return firstResponse;

    if (firstResponse) {
      firstResponse.resume();
      firstResponse.destroy();
    }

    onFallback?.(firstError
      ? firstError.message
      : `Agent tunnel rejected with HTTP ${firstResponse?.statusCode}, switching to raw CONNECT`);

    try {
      return await executeAttempt(reqOptions, runner.rawAgent, `proxy(${tag}/raw)`);
    } catch (err) {
      if (err.code === 'ABORTED' || err.code === 'PROXY_AUTH' || err.code === 'PROXY_CONNECT') throw err;
      throw firstError || err;
    }
  }

  /** Send an HTTPS request across configured providers with automatic failover. */
  async function request(reqOptions) {
    if (reqOptions.body && typeof reqOptions.body.pipe === 'function' && (mode === 'auto' || runners.length > 1)) {
      throw new TransportError('NETWORK', 'Stream request bodies cannot be retried across fallback/failover transports; pass a Buffer or string instead.');
    }

    if (mode === 'off') return executeAttempt(reqOptions, undefined, 'direct');

    let lastError = null;
    for (let i = 0; i < runners.length; i += 1) {
      try {
        return await sendWithRunner(runners[i], reqOptions);
      } catch (err) {
        if (err.code === 'ABORTED' || err.code === 'TLS') throw err;
        lastError = err;
        if (i < runners.length - 1) {
          reqOptions.onFallback?.(`Provider ${runners[i].proxy.host} failed (${err.code}), failing over to next proxy...`);
        }
      }
    }
    throw lastError || new TransportError('NETWORK', 'All proxy providers failed.');
  }

  return {
    mode,
    providers,
    getAgent: (index = 0) => {
      const runner = runners[index];
      if (!runner) return undefined;
      return runner.rawAgent || runner.libAgent || undefined;
    },
    request
  };
}
