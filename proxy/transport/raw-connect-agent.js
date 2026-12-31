/**
 * @module proxy/transport/raw-connect-agent
 * @description Pure Node.js HTTP/HTTPS CONNECT tunnel agent built on node:net and node:tls,
 * dynamically establishing encrypted proxy tunnels per outgoing target host and port.
 */

import { Agent as HttpsAgent } from 'node:https';
import { connect as netConnect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { TransportError, describeNetworkError } from './transport-error.js';
import { DEFAULT_BROWSER_USER_AGENT, buildProxyAuthHeader } from './config.js';

export const DEFAULT_CONNECT_TIMEOUT_MS = 30000;
export const MAX_PROXY_HANDSHAKE_BYTES = 64 * 1024;

/**
 * Pure Node.js HTTP/HTTPS CONNECT tunnel agent (node:net + node:tls).
 * Supports both plain HTTP proxies (PROXY_PROTOCOL=http) and TLS-encrypted
 * HTTPS proxies (PROXY_PROTOCOL=https, TLS-over-TLS).
 */
export class RawConnectAgent extends HttpsAgent {
  constructor(proxyConfig, options = {}) {
    super({ keepAlive: false });
    this.proxy = proxyConfig;
    this.connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
    this.userAgent = options.userAgent || DEFAULT_BROWSER_USER_AGENT;
    this.authorization = buildProxyAuthHeader(proxyConfig);
  }

  createConnection(options, callback) {
    const targetHost = options.hostname || options.host;
    const targetPort = Number(options.port) || 443;
    const target = `${targetHost}:${targetPort}`;
    const isTlsProxy = this.proxy.protocol === 'https';

    const socket = isTlsProxy
      ? tlsConnect({
          host: this.proxy.host,
          port: this.proxy.port,
          servername: isIP(this.proxy.host) ? '' : this.proxy.host,
          ALPNProtocols: ['http/1.1']
        })
      : netConnect({ host: this.proxy.host, port: this.proxy.port });

    let buffer = '';
    let settled = false;

    const cleanup = () => {
      socket.setTimeout(0);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      socket.off('close', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      callback(err);
    };

    const onTimeout = () => fail(new TransportError(
      'PROXY_CONNECT',
      `Proxy (${this.proxy.host}:${this.proxy.port}) did not answer CONNECT within ${this.connectTimeoutMs / 1000}s.`
    ));

    const onError = (err) => fail(new TransportError(
      'PROXY_CONNECT',
      `Failed to reach proxy ${this.proxy.host}:${this.proxy.port}: ${describeNetworkError(err)}`,
      { cause: err }
    ));

    const onClose = () => fail(new TransportError(
      'PROXY_CONNECT',
      `Proxy (${this.proxy.host}:${this.proxy.port}) closed connection prematurely during CONNECT.`
    ));

    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buffer.length > MAX_PROXY_HANDSHAKE_BYTES) {
          fail(new TransportError('PROXY_CONNECT', 'Oversized or malformed CONNECT response from proxy.'));
        }
        return;
      }

      cleanup();

      const headerBlock = buffer.slice(0, headerEnd);
      const statusLine = headerBlock.split('\r\n')[0] || '';
      const statusMatch = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})/);
      const status = statusMatch ? Number(statusMatch[1]) : 0;

      if (status !== 200) {
        settled = true;
        socket.destroy();
        const code = status === 407 || status === 403 ? 'PROXY_AUTH' : 'PROXY_CONNECT';
        const msg = status === 407
          ? 'Proxy rejected tunnel (HTTP 407 Proxy Authentication Required).'
          : status === 403
            ? 'Proxy refused tunnel (HTTP 403 Forbidden).'
            : `Proxy rejected CONNECT with "${statusLine}".`;
        callback(new TransportError(code, msg, { proxyStatus: status }));
        return;
      }

      const leftover = buffer.slice(headerEnd + 4);
      if (leftover) socket.unshift(Buffer.from(leftover, 'latin1'));

      const tlsSocket = tlsConnect({
        socket,
        servername: isIP(targetHost) ? '' : targetHost,
        ALPNProtocols: ['http/1.1']
      });

      const onTlsError = (err) => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        callback(new TransportError(
          'TLS',
          `TLS handshake failed with ${target}: ${describeNetworkError(err)}`,
          { cause: err }
        ));
      };

      tlsSocket.once('error', onTlsError);
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        tlsSocket.off('error', onTlsError);
        callback(null, tlsSocket);
      });
    };

    const readyEvent = isTlsProxy ? 'secureConnect' : 'connect';

    socket.setTimeout(this.connectTimeoutMs, onTimeout);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.on('data', onData);
    socket.once(readyEvent, () => {
      const lines = [
        `CONNECT ${target} HTTP/1.1`,
        `Host: ${target}`,
        `User-Agent: ${this.userAgent}`,
        'Proxy-Connection: keep-alive',
        ...(this.authorization ? [`Proxy-Authorization: ${this.authorization}`] : []),
        '',
        ''
      ];
      socket.write(lines.join('\r\n'));
    });
  }
}
