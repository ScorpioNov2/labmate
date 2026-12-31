/**
 * @module proxy/transport/config
 * @description Proxy configuration normalization, environment loading for outbound transport,
 * Basic Proxy-Authorization header construction, and URL serialization utilities.
 */

import { isIP } from 'node:net';

export const DEFAULT_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_CONNECT_TIMEOUT_MS = 30000;

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function assertValidPort(port, rawValue) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid proxy port (expected 1-65535): ${rawValue}`);
  }
}

/**
 * Normalize proxy configuration from either a URL string or a plain object.
 * Parses right-to-left so "@" inside VPN usernames (e.g. user@vpn.com:pass@host:port) is preserved.
 */
export function normalizeProxyConfig(input) {
  if (!input) return null;

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;

    const schemeMatch = /^(https?):\/\/(.+)$/i.exec(trimmed);
    if (!schemeMatch) {
      throw new Error(`Invalid proxy URL scheme (expected http:// or https://): ${trimmed}`);
    }
    const protocol = schemeMatch[1].toLowerCase();
    const remainder = schemeMatch[2].replace(/\/+$/, '');

    const atIndex = remainder.lastIndexOf('@');
    const authPart = atIndex !== -1 ? remainder.slice(0, atIndex) : '';
    const hostPortPart = atIndex !== -1 ? remainder.slice(atIndex + 1) : remainder;

    const hostMatch = /^(\[[^\]]+\]|[^:/]+):(\d{1,5})$/.exec(hostPortPart);
    if (!hostMatch) {
      throw new Error(`Invalid proxy host:port segment: ${hostPortPart}`);
    }

    const host = hostMatch[1].replace(/^\[|\]$/g, '');
    const port = Number(hostMatch[2]);
    assertValidPort(port, hostMatch[2]);

    let user = '';
    let pass = '';
    if (authPart) {
      const colonIndex = authPart.indexOf(':');
      if (colonIndex === -1) {
        user = safeDecode(authPart);
      } else {
        user = safeDecode(authPart.slice(0, colonIndex));
        pass = safeDecode(authPart.slice(colonIndex + 1));
      }
    }

    return { protocol, host, port, user, pass };
  }

  if (typeof input === 'object') {
    const rawProto = String(input.protocol || 'http').replace(/:$/, '').toLowerCase();
    const protocol = rawProto === 'https' ? 'https' : 'http';
    const host = String(input.host || '').trim().replace(/^\[|\]$/g, '');
    const port = Number(input.port);

    if (!host || !input.port) return null;
    assertValidPort(port, input.port);

    return {
      protocol,
      host,
      port,
      user: String(input.user || ''),
      pass: String(input.pass || '')
    };
  }

  return null;
}

/** Build Basic Proxy-Authorization header using raw credentials. */
export function buildProxyAuthHeader(proxy) {
  if (!proxy?.user && !proxy?.pass) return null;
  const token = Buffer.from(`${proxy.user || ''}:${proxy.pass || ''}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

/** Build URL-encoded proxy URL for third-party agents (https-proxy-agent). */
export function buildProxyUrl(proxy) {
  if (!proxy?.host || !proxy?.port) return null;
  const auth = proxy.user || proxy.pass
    ? `${encodeURIComponent(proxy.user || '')}:${encodeURIComponent(proxy.pass || '')}@`
    : '';
  const host = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
  return `${proxy.protocol || 'http'}://${auth}${host}:${proxy.port}`;
}

/**
 * Extract outbound proxy transport settings exclusively from PROXY_* environment variables.
 */
export function loadTransportConfigFromEnv(env = process.env) {
  const proxies = [];

  if (env.PROXY_URLS) {
    for (const item of String(env.PROXY_URLS).split(',')) {
      const normalized = normalizeProxyConfig(item);
      if (normalized) proxies.push(normalized);
    }
  }

  if (env.PROXY_HOST && env.PROXY_PORT) {
    const primary = normalizeProxyConfig({
      protocol: env.PROXY_PROTOCOL || 'http',
      host: env.PROXY_HOST,
      port: env.PROXY_PORT,
      user: env.PROXY_USER || '',
      pass: env.PROXY_PASS || ''
    });
    if (primary) proxies.push(primary);
  }

  return {
    mode: env.PROXY_MODE || 'auto',
    connectTimeoutMs: Number(env.PROXY_CONNECT_TIMEOUT_MS) || DEFAULT_CONNECT_TIMEOUT_MS,
    userAgent: env.PROXY_USER_AGENT || DEFAULT_BROWSER_USER_AGENT,
    proxies
  };
}
