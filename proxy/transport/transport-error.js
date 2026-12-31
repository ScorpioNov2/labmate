/**
 * @module proxy/transport/transport-error
 * @description Standardized network and proxy error classification with human-readable
 * socket/TLS error descriptions and retryability metadata.
 */

export const NON_RETRYABLE_CODES = new Set(['PROXY_AUTH', 'ABORTED']);

export class TransportError extends Error {
  /**
   * @param {'PROXY_AUTH'|'PROXY_CONNECT'|'TLS'|'NETWORK'|'TIMEOUT'|'ABORTED'} code
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'TransportError';
    this.code = code;

    const { cause, name, message: _msg, code: _code, stack, ...rest } = details;
    Object.assign(this, rest);
  }

  get isRetryable() {
    return !NON_RETRYABLE_CODES.has(this.code);
  }
}

const NETWORK_ERROR_DESCRIPTIONS = {
  ECONNREFUSED: 'Connection refused (verify proxy host, port, and service status)',
  EHOSTUNREACH: 'Host unreachable',
  ENETUNREACH: 'Network unreachable',
  ETIMEDOUT: 'Connection timed out',
  ECONNRESET: 'Connection reset by peer',
  EPIPE: 'Connection closed by peer',
  ENOTFOUND: 'DNS lookup failed (host not found)',
  EAI_AGAIN: 'Temporary DNS lookup failure',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate hostname mismatch',
  CERT_HAS_EXPIRED: 'TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Self-signed TLS certificate rejected',
  SELF_SIGNED_CERT_IN_CHAIN: 'Self-signed certificate in TLS chain rejected',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate signature verification failed',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'Local TLS issuer certificate missing'
};

export function describeNetworkError(err) {
  const code = err?.code || '';
  return NETWORK_ERROR_DESCRIPTIONS[code] || err?.message || 'Unknown network error';
}
