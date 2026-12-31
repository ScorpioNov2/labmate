/**
 * @file test/proxy.e2e.test.js
 * @description End-to-End (E2E) test suite for the proxy/ module using built-in node:test.
 * Run with: node --test
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { generateKeyPairSync, createSign } from 'node:crypto';

import {
  loadProxyGatewayConfig,
  parseDotEnvContent,
  createOpenAIRouter,
  createGeminiAdapter,
  createOpenAIAdapter,
  createAnthropicAdapter,
  createTransportOrchestrator,
  normalizeProxyConfig,
  TransportError
} from '../index.js';

const TEST_CONFIG = {
  proxyAuth: { user: 'user@vpn.com', pass: 's3cr3t!' },
  geminiKey: 'mock-goog-key',
  geminiModel: 'gemini-2.5-flash',
  openaiKey: 'mock-ds-key',
  openaiProvider: 'deepseek',
  openaiModel: 'deepseek-chat'
};

/** Generate a minimal self-signed X.509 certificate in memory for localhost TLS testing. */
function generateSelfSignedCert() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });

  const len = (n) => (n < 128 ? Buffer.from([n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
  const tlv = (tag, buf) => Buffer.concat([Buffer.from([tag]), len(buf.length), buf]);
  const seq = (...items) => tlv(0x30, Buffer.concat(items));
  const set = (...items) => tlv(0x31, Buffer.concat(items));
  const int = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const str = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
  const utc = (s) => tlv(0x17, Buffer.from(s, 'ascii'));

  const sha256WithRSA = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const cn = seq(set(seq(oid([0x55, 0x04, 0x03]), str('127.0.0.1'))));
  const validity = seq(utc('250101000000Z'), utc('350101000000Z'));
  const sanExt = seq(
    oid([0x55, 0x1d, 0x11]),
    tlv(0x04, seq(tlv(0x87, Buffer.from([127, 0, 0, 1])), tlv(0x82, Buffer.from('localhost'))))
  );
  const extensions = tlv(0xa3, seq(sanExt));

  const tbs = seq(
    tlv(0xa0, int(Buffer.from([0x02]))),
    int(Buffer.from([0x01])),
    sha256WithRSA,
    cn,
    validity,
    cn,
    pubDer,
    extensions
  );

  const signer = createSign('RSA-SHA256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = seq(tbs, sha256WithRSA, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));

  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

/** Start a local HTTP CONNECT tunnel proxy server. */
function startConnectProxy({ expectedAuth = null, rejectAll = false } = {}) {
  return new Promise((resolve) => {
    const activeSockets = new Set();
    const server = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end('CONNECT only');
    });

    server.on('connect', (req, clientSocket, head) => {
      if (rejectAll) {
        clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const [host, portStr] = req.url.split(':');
      const port = Number(portStr) || 443;
      const upstreamSocket = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      activeSockets.add(clientSocket);
      activeSockets.add(upstreamSocket);
      clientSocket.on('close', () => activeSockets.delete(clientSocket));
      upstreamSocket.on('close', () => activeSockets.delete(upstreamSocket));

      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise((r) => {
          for (const sock of activeSockets) sock.destroy();
          activeSockets.clear();
          server.closeAllConnections?.();
          server.close(r);
        })
      });
    });
  });
}

describe('Proxy Module E2E Suite', () => {
  let upstreamServer;
  let upstreamPort;
  let deadProxy;
  let healthyProxy;
  let gatewayServer;
  let gatewayPort;
  let lastGeminiBody = null;

  before(async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const creds = generateSelfSignedCert();

    upstreamServer = https.createServer(creds, (req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (req.url.startsWith('/v1beta/models?')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/embedding-001' }]
          }));
          return;
        }

        if (req.url.includes(':streamGenerateContent')) {
          lastGeminiBody = JSON.parse(raw || '{}');
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const wantsTool = JSON.stringify(lastGeminiBody).includes('weather');
          if (wantsTool) {
            const event = {
              candidates: [{
                content: {
                  parts: [{
                    functionCall: { name: 'get_weather', args: { city: 'Hanoi' } },
                    thoughtSignature: 'sig_abc_999'
                  }]
                },
                finishReason: 'STOP'
              }]
            };
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello ' }] } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'from Gemini!' }] }, finishReason: 'STOP' }] })}\n\n`);
          }
          res.end();
          return;
        }

        if (req.url === '/v1/chat/completions') {
          const parsed = JSON.parse(raw || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-upstream',
            object: 'chat.completion',
            model: parsed.model,
            choices: [{ index: 0, message: { role: 'assistant', content: `Echo: ${parsed.model}` }, finish_reason: 'stop' }]
          }));
          return;
        }

        // Anthropic Messages API endpoint
        if (req.url === '/v1/messages') {
          const parsed = JSON.parse(raw || '{}');
          if (parsed.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const events = [
              { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_01abc', name: 'run_ssh', input: {} } } },
              { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"uname -a"}' } } },
              { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } },
              { event: 'message_stop', data: { type: 'message_stop' } }
            ];
            for (const item of events) {
              res.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
            }
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              id: 'msg_01xyz',
              type: 'message',
              role: 'assistant',
              model: parsed.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: `Claude reply (${parsed.model}): system=${parsed.system?.[0]?.text || 'none'}` }]
            }));
          }
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });
    });

    await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r));
    upstreamPort = upstreamServer.address().port;

    deadProxy = await startConnectProxy({ rejectAll: true });
    const expectedAuth = `Basic ${Buffer.from(`${TEST_CONFIG.proxyAuth.user}:${TEST_CONFIG.proxyAuth.pass}`).toString('base64')}`;
    healthyProxy = await startConnectProxy({ expectedAuth });

    const transport = createTransportOrchestrator({
      mode: 'raw',
      proxies: [
        { protocol: 'http', host: '127.0.0.1', port: deadProxy.port },
        {
          protocol: 'http',
          host: '127.0.0.1',
          port: healthyProxy.port,
          user: TEST_CONFIG.proxyAuth.user,
          pass: TEST_CONFIG.proxyAuth.pass
        }
      ]
    });

    const geminiAdapter = createGeminiAdapter({
      transport,
      apiKey: TEST_CONFIG.geminiKey,
      apiHost: `127.0.0.1:${upstreamPort}`,
      defaultModel: TEST_CONFIG.geminiModel
    });

    const openaiAdapter = createOpenAIAdapter({
      name: TEST_CONFIG.openaiProvider,
      transport,
      apiKey: TEST_CONFIG.openaiKey,
      baseUrl: `https://127.0.0.1:${upstreamPort}/v1`
    });

    const anthropicAdapter = createAnthropicAdapter({
      transport,
      apiKey: TEST_CONFIG.anthropicKey || 'test-ant-key',
      baseUrl: `https://127.0.0.1:${upstreamPort}/v1`,
      defaultModel: TEST_CONFIG.anthropicModel || 'claude-sonnet-4-20250514'
    });

    const router = createOpenAIRouter({
      adapters: {
        gemini: geminiAdapter,
        anthropic: anthropicAdapter,
        [TEST_CONFIG.openaiProvider]: openaiAdapter
      },
      defaultProvider: 'gemini'
    });

    gatewayServer = http.createServer(async (req, res) => {
      const handled = await router.handleRequest(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end('Route not matched');
      }
    });

    await new Promise((r) => gatewayServer.listen(0, '127.0.0.1', r));
    gatewayPort = gatewayServer.address().port;
  });

  after(async () => {
    gatewayServer.closeAllConnections?.();
    await new Promise((r) => gatewayServer.close(r));
    await healthyProxy.close();
    await deadProxy.close();
    upstreamServer.closeAllConnections?.();
    await new Promise((r) => upstreamServer.close(r));
  });

  it('1. Parses .env content and loads gateway config cleanly', () => {
    const parsed = parseDotEnvContent('export PORT=9000\nGEMINI_API_KEY="secret_key" # comment');
    assert.equal(parsed.PORT, '9000');
    assert.equal(parsed.GEMINI_API_KEY, 'secret_key');

    const cfg = loadProxyGatewayConfig({ env: { PORT: '9090', PROXY_HOST: '10.0.0.1', PROXY_PORT: '8080' } });
    assert.equal(cfg.server.port, 9090);
    assert.equal(cfg.transport.proxies[0].host, '10.0.0.1');
  });

  it('2. Config normalization preserves "@" in VPN usernames', () => {
    const cfg = normalizeProxyConfig('http://user@vpn.com:p@ss@127.0.0.1:8080');
    assert.equal(cfg.user, 'user@vpn.com');
    assert.equal(cfg.pass, 'p@ss');
  });

  it('3. Rejects invalid proxy authentication with TransportError(PROXY_AUTH)', async () => {
    const badTransport = createTransportOrchestrator({
      mode: 'raw',
      proxy: { protocol: 'http', host: '127.0.0.1', port: healthyProxy.port, user: 'wrong', pass: 'creds' }
    });

    await assert.rejects(
      () => badTransport.request({ url: `https://127.0.0.1:${upstreamPort}/v1beta/models?` }),
      (err) => err instanceof TransportError && err.code === 'PROXY_AUTH'
    );
  });

  it('4. Fails over from dead proxy to healthy proxy & filters Gemini models', async () => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.data.map((m) => m.id), [TEST_CONFIG.geminiModel]);
  });

  it('5. Translates non-streaming Gemini Chat Completion through CONNECT tunnel', async () => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `gemini/${TEST_CONFIG.geminiModel}`,
        stream: false,
        messages: [{ role: 'user', content: 'Say hi' }]
      })
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'Hello from Gemini!');
  });

  it('6. Streams SSE chunks and preserves thoughtSignature across tool call turns', async () => {
    const res1 = await fetch(`http://127.0.0.1:${gatewayPort}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: TEST_CONFIG.geminiModel,
        stream: true,
        tools: [{
          type: 'function',
          function: {
            name: 'get_weather',
            parameters: { type: 'object', additionalProperties: false, properties: { city: { type: 'string' } } }
          }
        }],
        messages: [{ role: 'user', content: 'Check weather in Hanoi' }]
      })
    });

    assert.equal(res1.status, 200);
    const sseText = await res1.text();
    assert.match(sseText, /"name":"get_weather"/);
    assert.match(sseText, /data: \[DONE\]/);

    const callIdMatch = /"id":"(call_[a-f0-9]+)"/.exec(sseText);
    assert.ok(callIdMatch, 'Expected tool call ID in SSE response');
    const callId = callIdMatch[1];

    const res2 = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: TEST_CONFIG.geminiModel,
        stream: false,
        messages: [
          { role: 'user', content: 'Check weather in Hanoi' },
          {
            role: 'assistant',
            tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Hanoi"}' } }]
          },
          { role: 'tool', tool_call_id: callId, content: '{"temp":28}' }
        ]
      })
    });

    assert.equal(res2.status, 200);
    const modelTurn = lastGeminiBody.contents.find((c) => c.role === 'model');
    assert.equal(modelTurn.parts[0].thoughtSignature, 'sig_abc_999');
  });

  it('7. Routes prefixed models to OpenAI-compatible pass-through adapter', async () => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `${TEST_CONFIG.openaiProvider}/${TEST_CONFIG.openaiModel}`,
        messages: [{ role: 'user', content: 'Ping' }]
      })
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, `Echo: ${TEST_CONFIG.openaiModel}`);
  });

  it('8. Blocks cross-origin browser requests at inbound router', async () => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(res.status, 403);
  });

  it('9. Translates non-streaming OpenAI request to Anthropic Messages API', async () => {
    const anthropicModel = TEST_CONFIG.anthropicModel || 'claude-sonnet-4-20250514';
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `anthropic/${anthropicModel}`,
        stream: false,
        messages: [
          { role: 'system', content: 'Be concise' },
          { role: 'user', content: 'Hello Claude' }
        ]
      })
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(
      data.choices[0].message.content,
      `Claude reply (${anthropicModel}): system=Be concise`
    );
    assert.equal(data.choices[0].finish_reason, 'stop');
  });

  it('10. Streams Anthropic tool_use SSE events as OpenAI tool_calls chunks', async () => {
    const anthropicModel = TEST_CONFIG.anthropicModel || 'claude-sonnet-4-20250514';
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `anthropic/${anthropicModel}`,
        stream: true,
        tools: [{
          type: 'function',
          function: {
            name: 'run_ssh',
            parameters: { type: 'object', properties: { command: { type: 'string' } } }
          }
        }],
        messages: [{ role: 'user', content: 'Check kernel version' }]
      })
    });

    assert.equal(res.status, 200);
    const sseText = await res.text();
    assert.match(sseText, /"id":"toolu_01abc"/);
    assert.match(sseText, /"name":"run_ssh"/);
    assert.match(sseText, /\\"command\\":\\"uname -a\\"/);
    assert.match(sseText, /"finish_reason":"tool_calls"/);
    assert.match(sseText, /data: \[DONE\]/);
  });
});
