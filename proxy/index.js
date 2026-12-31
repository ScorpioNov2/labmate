/**
 * @module proxy
 * @description Public entrypoint for the reusable proxy module, exporting the inbound
 * OpenAI-compatible router, provider translation adapters, outbound proxy transport,
 * and environment configuration loaders.
 */

export { loadProxyGatewayConfig, parseDotEnvContent } from './config.js';
export { createOpenAIRouter } from './server/openai-router.js';
export { createGeminiAdapter } from './adapters/gemini.js';
export { translateOpenAIToGemini, createSseParser, sanitizeToolSchema } from './adapters/gemini-codec.js';
export { createOpenAIAdapter } from './adapters/openai.js';
export { createAnthropicAdapter } from './adapters/anthropic.js';
export { translateOpenAIToAnthropic } from './adapters/anthropic-codec.js';
export { createTransportOrchestrator } from './transport/orchestrator.js';
export { RawConnectAgent } from './transport/raw-connect-agent.js';
export {
  normalizeProxyConfig,
  buildProxyAuthHeader,
  buildProxyUrl,
  loadTransportConfigFromEnv
} from './transport/config.js';
export { TransportError, describeNetworkError } from './transport/transport-error.js';
