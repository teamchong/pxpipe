import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, connect as netConnect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createProxy,
  isResponsesContinuation,
  type ProxyEvent,
  transformOpenAIResponses,
} from '../src/core/index.js';
import { toTrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';
import { renderRecentFragment } from '../src/dashboard/fragments.js';
import type { RecentPayload } from '../src/dashboard/types.js';
import { decompressNodeRequestBody } from '../src/node-decompress.js';
import { CertificateAuthority } from '../src/warp/ca.js';
import { createWarpHandlers, writeUpgradeRequired } from '../src/warp/connect.js';
import { defaultRoutes } from '../src/warp/index.js';
import { matchRoute, parseRoute } from '../src/warp/route.js';

const realFetch = globalThis.fetch;
const origModels = process.env.PXPIPE_MODELS;

/** Synthetic valid JWT shape (header + payload + signature, inert content). */
const CHATGPT_JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJjb2RleC11c2VyIn0.sig';

function bigCodexRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'gpt-5.6-sol',
    stream: true,
    instructions: 'You are Codex, an engineering assistant. '.repeat(250),
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Summarize the repository layout.' }] },
    ],
    ...extra,
  };
}
function captureEvent(): { onRequest: (e: ProxyEvent) => void; wait: Promise<ProxyEvent> } {
  let resolve!: (e: ProxyEvent) => void;
  const wait = new Promise<ProxyEvent>((r) => {
    resolve = r;
  });
  return { onRequest: (e) => resolve(e), wait };
}

function readSocketResponse(socket: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

function sendConnectAndTlsUpgrade(
  proxyPort: number,
  authority: string,
  servername: string,
  path: string,
  caCertPem: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: '127.0.0.1', port: proxyPort }, () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    sock.on('error', reject);
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.off('data', onData);
      if (!buf.startsWith('HTTP/1.1 200')) {
        sock.destroy();
        reject(new Error(`unexpected CONNECT response: ${buf.slice(0, end)}`));
        return;
      }
      const tlsSock = tlsConnect({
        socket: sock,
        servername,
        ca: [caCertPem],
        rejectUnauthorized: true,
      });
      tlsSock.on('error', reject);
      tlsSock.once('secureConnect', () => {
        const req = [
          `GET ${path} HTTP/1.1`,
          `Host: ${authority}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        tlsSock.write(req);
        readSocketResponse(tlsSock).then(resolve, reject);
      });
    };
    sock.on('data', onData);
  });
}

beforeEach(() => {
  process.env.PXPIPE_MODELS = 'fable-5,gpt-5.6-sol,gemini-3.6-flash';
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (origModels === undefined) delete process.env.PXPIPE_MODELS;
  else process.env.PXPIPE_MODELS = origModels;
});

describe('Codex warp default routes', () => {
  it('matches OpenAI and ChatGPT Codex Responses endpoints without intercepting compact or models', () => {
    const routes = defaultRoutes(47821);
    expect(matchRoute(routes, 'api.openai.com:443', '/v1/responses')).not.toBeNull();
    expect(matchRoute(routes, 'api.openai.com:443', '/v1/chat/completions')).not.toBeNull();
    expect(matchRoute(routes, 'chatgpt.com:443', '/backend-api/codex/responses')).not.toBeNull();

    // Non-inference sibling paths stay untouched so Codex model listing and
    // server compaction continue directly against the real upstream.
    expect(matchRoute(routes, 'api.openai.com:443', '/v1/responses/compact')).toBeNull();
    expect(matchRoute(routes, 'api.openai.com:443', '/v1/models')).toBeNull();
    expect(matchRoute(routes, 'chatgpt.com:443', '/backend-api/codex/models')).toBeNull();
    expect(matchRoute(routes, 'chatgpt.com:443', '/backend-api/codex/responses/compact')).toBeNull();
  });
});

describe('WebSocket 426 fallback for Codex', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('rejects matched TLS WebSocket upgrades with HTTP 426 in warp and never contacts real upstream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-codex-ws-'));
    dirs.push(dir);
    const ca = CertificateAuthority.loadOrCreate(dir);
    const diverts: Array<{ host: string; path: string; target: string }> = [];

    const handlers = createWarpHandlers({
      routes: defaultRoutes(47821),
      ca,
      onDivert: (host, path, target) => diverts.push({ host, path, target }),
    });

    const proxy = createHttpServer(handlers.handleAbsoluteForm);
    proxy.on('connect', handlers.handleConnect);
    proxy.on('upgrade', handlers.handleProxyUpgrade);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));

    try {
      const port = (proxy.address() as AddressInfo).port;
      const caCertPem = readFileSync(ca.certPath, 'utf8');
      const resp = await sendConnectAndTlsUpgrade(
        port,
        'chatgpt.com:443',
        'chatgpt.com',
        '/backend-api/codex/responses',
        caCertPem,
      );
      expect(resp.startsWith('HTTP/1.1 426 Upgrade Required\r\n')).toBe(true);
      expect(resp).toContain('HTTP SSE');
      expect(diverts).toEqual([
        {
          host: 'chatgpt.com:443',
          path: '/backend-api/codex/responses',
          target: 'http://127.0.0.1:47821',
        },
      ]);
    } finally {
      proxy.close();
    }
  });

  it('splices unmatched TLS WebSocket upgrades to the real upstream instead of returning 426', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-codex-ws-pass-'));
    dirs.push(dir);
    const ca = CertificateAuthority.loadOrCreate(dir);

    let upstreamConnections = 0;
    const upstream = createTcpServer((sock) => {
      upstreamConnections++;
      // Immediately close — we only need to prove warp attempted to reach
      // the real upstream instead of answering 426 locally.
      sock.destroy();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const diverts: Array<{ host: string; path: string; target: string }> = [];
    const handlers = createWarpHandlers({
      routes: [parseRoute(`127.0.0.1:${upstreamPort}/v1/responses=http://127.0.0.1:47821`)],
      ca,
      onDivert: (host, path, target) => diverts.push({ host, path, target }),
    });
    const proxy = createHttpServer(handlers.handleAbsoluteForm);
    proxy.on('connect', handlers.handleConnect);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));

    try {
      const proxyPort = (proxy.address() as AddressInfo).port;
      const caCertPem = readFileSync(ca.certPath, 'utf8');
      // Matched path -> 426 locally, 0 upstream connections.
      const matched = await sendConnectAndTlsUpgrade(
        proxyPort,
        `127.0.0.1:${upstreamPort}`,
        '127.0.0.1',
        '/v1/responses',
        caCertPem,
      );
      expect(matched.startsWith('HTTP/1.1 426 Upgrade Required\r\n')).toBe(true);
      expect(upstreamConnections).toBe(0);
      expect(diverts).toHaveLength(1);

      // Unmatched path on the same host -> raw TLS splice attempted against real upstream.
      const unmatched = await sendConnectAndTlsUpgrade(
        proxyPort,
        `127.0.0.1:${upstreamPort}`,
        '127.0.0.1',
        '/remote-control',
        caCertPem,
      ).catch(() => '');
      expect(unmatched.startsWith('HTTP/1.1 426')).toBe(false);
      expect(upstreamConnections).toBe(1);
      expect(diverts).toHaveLength(1);
    } finally {
      proxy.close();
      upstream.close();
    }
  });

  it('rejects matched plain-HTTP forward-proxy WebSocket upgrades with 426 and forwards unmatched paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-codex-http-ws-'));
    dirs.push(dir);
    const ca = CertificateAuthority.loadOrCreate(dir);

    let upstreamUpgrades = 0;
    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    upstream.on('upgrade', (_req, socket) => {
      upstreamUpgrades++;
      socket.end(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const handlers = createWarpHandlers({
      routes: [parseRoute(`127.0.0.1:${upstreamPort}/v1/responses=http://127.0.0.1:47821`)],
      ca,
    });
    const proxy = createHttpServer(handlers.handleAbsoluteForm);
    proxy.on('upgrade', handlers.handleProxyUpgrade);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));

    const sendPlainUpgrade = (uri: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = netConnect(
          { host: '127.0.0.1', port: (proxy.address() as AddressInfo).port },
          () => {
            sock.write(
              [
                `GET ${uri} HTTP/1.1`,
                `Host: 127.0.0.1:${upstreamPort}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version: 13',
                '',
                '',
              ].join('\r\n'),
            );
          },
        );
        sock.on('error', reject);
        readSocketResponse(sock).then(resolve, reject);
      });

    try {
      const matched = await sendPlainUpgrade(`http://127.0.0.1:${upstreamPort}/v1/responses`);
      expect(matched.startsWith('HTTP/1.1 426 Upgrade Required\r\n')).toBe(true);
      expect(upstreamUpgrades).toBe(0);

      const unmatched = await sendPlainUpgrade(`http://127.0.0.1:${upstreamPort}/remote-control`);
      expect(unmatched.startsWith('HTTP/1.1 101 Switching Protocols\r\n')).toBe(true);
      expect(upstreamUpgrades).toBe(1);
    } finally {
      proxy.close();
      upstream.close();
    }
  });

  it('rejects direct-proxy WebSocket upgrades with HTTP 426 via writeUpgradeRequired', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    server.on('upgrade', (_req, socket) => writeUpgradeRequired(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const resp = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port }, () => {
          sock.write(
            [
              'GET /v1/responses HTTP/1.1',
              `Host: 127.0.0.1:${port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version: 13',
              '',
              '',
            ].join('\r\n'),
          );
        });
        sock.on('error', reject);
        readSocketResponse(sock).then(resolve, reject);
      });
      expect(resp.startsWith('HTTP/1.1 426 Upgrade Required\r\n')).toBe(true);
    } finally {
      server.close();
    }
  });
});

describe('ChatGPT Codex upstream routing', () => {
  it('routes /backend-api/codex/* to https://chatgpt.com automatically when openAIUpstream is unset', async () => {
    const seenUrls: string[] = [];
    const seenAuths: Array<string | null> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      seenAuths.push(new Headers(init?.headers).get('authorization'));
      return new Response(JSON.stringify({ id: 'resp_1', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const proxy = createProxy({
      transform: { compress: false },
      gzipUpstream: false,
    });

    await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${CHATGPT_JWT}`,
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
      }),
    );

    await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/models?client_version=0.1.0', {
        method: 'GET',
        headers: { authorization: `Bearer ${CHATGPT_JWT}` },
      }),
    );

    // /v1/responses still defaults to api.openai.com.
    await proxy(
      new Request('http://127.0.0.1:47821/v1/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-proj-example',
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
      }),
    );

    expect(seenUrls).toEqual([
      'https://chatgpt.com/backend-api/codex/responses',
      'https://chatgpt.com/backend-api/codex/models?client_version=0.1.0',
      'https://api.openai.com/v1/responses',
    ]);
    expect(seenAuths).toEqual([
      `Bearer ${CHATGPT_JWT}`,
      `Bearer ${CHATGPT_JWT}`,
      'Bearer sk-proj-example',
    ]);
  });

  it('respects an explicit openAIUpstream override for /backend-api/codex/responses', async () => {
    let seenUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(JSON.stringify({ id: 'resp_2', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const proxy = createProxy({
      openAIUpstream: 'https://codex-gateway.internal',
      transform: { compress: false },
      gzipUpstream: false,
    });

    await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${CHATGPT_JWT}`,
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
      }),
    );

    expect(seenUrl).toBe('https://codex-gateway.internal/backend-api/codex/responses');
  });

  it('does not override Cloudflare AI Gateway routing for /backend-api/codex/responses', async () => {
    let seenUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(JSON.stringify({ id: 'resp_gw', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const proxy = createProxy({
      provider: 'cloudflare-ai-gateway',
      gatewayBaseUrl: 'https://gateway.ai.cloudflare.com/v1/acct123/gw123',
      transform: { compress: false },
      gzipUpstream: false,
    });
    await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${CHATGPT_JWT}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
      }),
    );

    expect(seenUrl).toBe('https://gateway.ai.cloudflare.com/v1/acct123/gw123/openai/backend-api/codex/responses');
  });
});

describe('Inbound Content-Encoding decompression (zstd / gzip / brotli)', () => {
  it('decompresses zstd Codex ChatGPT-auth requests, compresses prompt, strips content-encoding, and routes to chatgpt.com', async () => {
    let seenUrl = '';
    let seenEncoding: string | null = 'unset';
    let seenBodyText = '';
    const cap = captureEvent();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenEncoding = new Headers(init?.headers).get('content-encoding');
      seenBodyText = new TextDecoder().decode(init?.body as Uint8Array);
      const sse =
        `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 900, output_tokens: 40, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`;
      const res = new Response(sse, { status: 200 });
      res.headers.delete('content-type');
      return res;
    }) as typeof fetch;

    const proxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      gzipUpstream: false,
      onRequest: cap.onRequest,
    });

    const rawJson = Buffer.from(JSON.stringify(bigCodexRequest()));
    const zstdBody = zstdCompressSync(rawJson);

    const res = await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'zstd',
          authorization: `Bearer ${CHATGPT_JWT}`,
        },
        body: zstdBody,
      }),
    );
    await res.text();
    const captured = await cap.wait;

    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(seenEncoding).toBeNull();
    const sent = JSON.parse(seenBodyText) as { input: unknown[]; instructions?: string };
    expect(Array.isArray(sent.input)).toBe(true);
    expect(captured.info?.compressed).toBe(true);
    expect(captured.info?.imageCount).toBeGreaterThan(0);
    expect(captured.model).toBe('gpt-5.6-sol');
    expect(captured.usage?.input_tokens).toBe(900);
  });

  it('decompresses gzip and multi-layer gzip, zstd bodies cleanly', async () => {
    let seenEncoding: string | null = 'unset';
    const cap1 = captureEvent();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenEncoding = new Headers(init?.headers).get('content-encoding');
      return new Response(JSON.stringify({ id: 'ok', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    // Built-in Web DecompressionStream handles gzip even with no Node hook.
    const workerStyleProxy = createProxy({
      gzipUpstream: false,
      onRequest: cap1.onRequest,
    });

    const payload = Buffer.from(JSON.stringify(bigCodexRequest({ stream: false })));
    const gzRes = await workerStyleProxy(
      new Request('http://127.0.0.1:47821/v1/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          authorization: 'Bearer sk-proj-example',
        },
        body: gzipSync(payload),
      }),
    );
    await gzRes.text();
    const captured1 = await cap1.wait;
    expect(gzRes.status).toBe(200);
    expect(seenEncoding).toBeNull();
    expect(captured1.info?.compressed).toBe(true);

    // Multi-layer Content-Encoding: gzip, zstd (applied gzip first, then zstd).
    const cap2 = captureEvent();
    const nodeStyleProxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      gzipUpstream: false,
      onRequest: cap2.onRequest,
    });
    const layered = zstdCompressSync(gzipSync(payload));
    const layeredRes = await nodeStyleProxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip, zstd',
          authorization: `Bearer ${CHATGPT_JWT}`,
        },
        body: layered,
      }),
    );
    await layeredRes.text();
    const captured2 = await cap2.wait;
    expect(layeredRes.status).toBe(200);
    expect(seenEncoding).toBeNull();
    expect(captured2.info?.compressed).toBe(true);
  });

  it('bounds zstd and gzip decompression bombs against maxRequestBytes (reject and passthrough policies)', async () => {
    const bigPayload = Buffer.from(JSON.stringify({ model: 'gpt-5.6-sol', input: 'x'.repeat(20_000) }));
    const zstdBomb = zstdCompressSync(bigPayload);
    const gzipBomb = gzipSync(bigPayload);
    expect(zstdBomb.byteLength).toBeLessThan(500);
    expect(gzipBomb.byteLength).toBeLessThan(500);

    let upstreamCalls = 0;
    let seenEncoding: string | null = null;
    let seenWireBytes = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamCalls++;
      seenEncoding = new Headers(init?.headers).get('content-encoding');
      seenWireBytes = (init?.body as Uint8Array).byteLength;
      return new Response(JSON.stringify({ id: 'ok', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    // Reject policy -> 413 without calling upstream.
    const rejectProxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      maxRequestBytes: 4096,
      oversizedBodyPolicy: 'reject',
      gzipUpstream: false,
    });
    const r1 = await rejectProxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' },
        body: zstdBomb,
      }),
    );
    expect(r1.status).toBe(413);
    const r2 = await rejectProxy(
      new Request('http://127.0.0.1:47821/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: gzipBomb,
      }),
    );
    expect(r2.status).toBe(413);
    expect(upstreamCalls).toBe(0);

    // Passthrough policy -> forwards original compressed bytes + Content-Encoding untouched.
    const cap = captureEvent();
    const passProxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      maxRequestBytes: 4096,
      oversizedBodyPolicy: 'passthrough',
      gzipUpstream: false,
      onRequest: cap.onRequest,
    });
    const r3 = await passProxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' },
        body: zstdBomb,
      }),
    );
    await r3.text();
    const captured = await cap.wait;
    expect(r3.status).toBe(200);
    expect(upstreamCalls).toBe(1);
    expect(seenEncoding).toBe('zstd');
    expect(seenWireBytes).toBe(zstdBomb.byteLength);
    expect(captured.info?.reason).toBe('body_too_large');
  });

  it('passes unsupported or corrupt Content-Encoding through untouched with explicit skip reasons', async () => {
    const rawJson = Buffer.from(JSON.stringify(bigCodexRequest({ stream: false })));
    const zstdBody = zstdCompressSync(rawJson);

    const seen: Array<{ encoding: string | null; body: Uint8Array }> = [];
    const cap1 = captureEvent();
    const cap2 = captureEvent();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        encoding: new Headers(init?.headers).get('content-encoding'),
        body: init?.body as Uint8Array,
      });
      return new Response(JSON.stringify({ id: 'ok', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    // No decompressRequestBody hook (Cloudflare Workers / older Node): zstd is unsupported.
    const workerProxy = createProxy({
      gzipUpstream: false,
      onRequest: cap1.onRequest,
    });
    const res1 = await workerProxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' },
        body: zstdBody,
      }),
    );
    await res1.text();
    const ev1 = await cap1.wait;
    expect(res1.status).toBe(200);
    expect(seen[0]?.encoding).toBe('zstd');
    expect(Buffer.from(seen[0]!.body).equals(zstdBody)).toBe(true);
    expect(ev1.info?.reason).toBe('unsupported_encoding');

    // Corrupt zstd bytes with Node decompressor -> invalid_encoding passthrough.
    const nodeProxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      gzipUpstream: false,
      onRequest: cap2.onRequest,
    });
    const corrupt = Buffer.from('definitely-not-zstd');
    const res2 = await nodeProxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' },
        body: corrupt,
      }),
    );
    await res2.text();
    const ev2 = await cap2.wait;
    expect(res2.status).toBe(200);
    expect(seen[1]?.encoding).toBe('zstd');
    expect(Buffer.from(seen[1]!.body).equals(corrupt)).toBe(true);
    expect(ev2.info?.reason).toBe('invalid_encoding');
  });

  it('supports brotli inbound decompression via decompressNodeRequestBody', () => {
    const raw = Buffer.from('{"model":"gpt-5.6-sol","input":"hello"}');
    const br = brotliCompressSync(raw);
    const decoded = decompressNodeRequestBody('br', br, 1024);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(Buffer.from(decoded.bytes).toString('utf8')).toBe(raw.toString('utf8'));
    }
  });

  it('forwards bypassed zstd Codex SSE requests untouched while still extracting SSE usage', async () => {
    let seenEncoding: string | null = null;
    const cap = captureEvent();
    const sse =
      `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 777, output_tokens: 22 } } })}\n\n`;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenEncoding = new Headers(init?.headers).get('content-encoding');
      const res = new Response(sse, { status: 200 });
      res.headers.delete('content-type');
      return res;
    }) as typeof fetch;

    const proxy = createProxy({
      decompressRequestBody: decompressNodeRequestBody,
      gzipUpstream: false,
      onRequest: cap.onRequest,
    });

    const zstdBody = zstdCompressSync(Buffer.from(JSON.stringify(bigCodexRequest({ stream: true }))));
    const res = await proxy(
      new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'zstd',
          'x-pxpipe-bypass': '1',
          authorization: `Bearer ${CHATGPT_JWT}`,
        },
        body: zstdBody,
      }),
    );
    await res.text();
    const captured = await cap.wait;
    expect(res.status).toBe(200);
    expect(seenEncoding).toBe('zstd');
    expect(captured.usage?.input_tokens).toBe(777);
  });
});

describe('OpenAI Responses previous_response_id detection and dashboard warnings', () => {
  it('detects previous_response_id continuations and leaves delta payloads untouched', async () => {
    const deltaJson = JSON.stringify(bigCodexRequest({ previous_response_id: 'resp_prev_123' }));
    const deltaBytes = new TextEncoder().encode(deltaJson);
    const fullBytes = new TextEncoder().encode(JSON.stringify(bigCodexRequest()));

    expect(isResponsesContinuation(deltaBytes)).toBe(true);
    expect(isResponsesContinuation(fullBytes)).toBe(false);
    expect(isResponsesContinuation(new TextEncoder().encode(JSON.stringify({ previous_response_id: '   ' })))).toBe(
      false,
    );

    const { body, info } = await transformOpenAIResponses(deltaBytes, {});
    expect(info.compressed).toBe(false);
    expect(info.reason).toBe('previous_response_id');
    expect(info.threadContinue).toBe(true);
    expect(new TextDecoder().decode(body)).toBe(deltaJson);
  });

  it('marks threadContinue on proxy events and TrackEvents even when the model is not in PXPIPE_MODELS', async () => {
    const cap = captureEvent();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'resp_2',
          usage: { input_tokens: 1500, output_tokens: 50, input_tokens_details: { cached_tokens: 1200 } },
          output: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const proxy = createProxy({
      gzipUpstream: false,
      onRequest: cap.onRequest,
    });

    const res = await proxy(
      new Request('http://127.0.0.1:47821/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-proj-example' },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          previous_response_id: 'resp_1',
          input: 'next turn delta',
        }),
      }),
    );
    await res.text();
    const captured = await cap.wait;

    expect(captured.info?.threadContinue).toBe(true);
    const track = toTrackEvent(captured);
    expect(track.thread_continue).toBe(true);
  });

  it('renders separate dashboard warnings for Responses previous_response_id, Claude Message Threads, and unsupported Content-Encoding', async () => {
    const dash = new DashboardState(
      { eventsFile: '/nonexistent/events.jsonl', sidecarDir: '/nonexistent/bodies' },
      async () => new Map(),
    );

    // 1. OpenAI Responses previous_response_id delta
    dash.update({
      method: 'POST',
      path: '/backend-api/codex/responses',
      model: 'gpt-5.6-sol',
      accountingProvider: 'openai',
      status: 200,
      durationMs: 200,
      info: {
        compressed: false,
        reason: 'previous_response_id',
        threadContinue: true,
        origChars: 0,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
      },
    });
    const html1 = renderRecentFragment((await dash.serveRecent().json()) as RecentPayload);
    expect(html1).toContain('previous_response_id');
    expect(html1).toContain('pxpipe warp -- codex');
    expect(html1).toContain('HTTP 426');
    expect(html1).not.toContain('CLAUDE_CODE_TETHER_LIVE');
    expect(html1).not.toContain('enable_request_compression');

    // 2. Unsupported inbound Content-Encoding (e.g. zstd on Workers / older Node)
    dash.update({
      method: 'POST',
      path: '/backend-api/codex/responses',
      accountingProvider: 'openai',
      status: 200,
      durationMs: 120,
      info: {
        compressed: false,
        reason: 'unsupported_encoding',
        origChars: 0,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
      },
    });
    const html2 = renderRecentFragment((await dash.serveRecent().json()) as RecentPayload);
    expect(html2).toContain('Content-Encoding');
    expect(html2).toContain('Node &gt;= 22.15');
    expect(html2).toContain('enable_request_compression = false');

    // 3. Claude Message Thread continue still gets the Claude-specific warning
    dash.update({
      method: 'POST',
      path: '/v1/messages',
      model: 'fable-5',
      accountingProvider: 'anthropic',
      status: 200,
      durationMs: 180,
      info: {
        compressed: false,
        threadContinue: true,
        origChars: 0,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
      },
    });
    const html3 = renderRecentFragment((await dash.serveRecent().json()) as RecentPayload);
    expect(html3).toContain('Message Thread');
    expect(html3).toContain('CLAUDE_CODE_TETHER_LIVE=0');
  });

  it('preserves reason and thread_continue across DashboardState.replay()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-codex-replay-'));
    try {
      const eventsFile = join(dir, 'events.jsonl');
      const lines = [
        JSON.stringify({
          ts: '2026-11-29T10:00:00.000Z',
          method: 'POST',
          path: '/backend-api/codex/responses',
          model: 'gpt-5.6-sol',
          accounting_provider: 'openai',
          status: 200,
          duration_ms: 150,
          compressed: false,
          reason: 'previous_response_id',
          thread_continue: true,
        }),
        JSON.stringify({
          ts: '2026-11-29T10:00:01.000Z',
          method: 'POST',
          path: '/backend-api/codex/responses',
          accounting_provider: 'openai',
          status: 200,
          duration_ms: 110,
          compressed: false,
          reason: 'unsupported_encoding',
        }),
      ];
      writeFileSync(eventsFile, `${lines.join('\n')}\n`, 'utf8');

      const dash = new DashboardState({ eventsFile, sidecarDir: join(dir, 'bodies') }, async () => new Map());
      await dash.replay(eventsFile);

      const recent = (await dash.serveRecent().json()) as RecentPayload;
      expect(recent.recent[0]?.reason).toBe('previous_response_id');
      expect(recent.recent[0]?.thread_continue).toBe(true);
      expect(recent.recent[1]?.reason).toBe('unsupported_encoding');
      const html = renderRecentFragment(recent);
      expect(html).toContain('previous_response_id');
      expect(html).toContain('Content-Encoding');
      expect(html).not.toContain('CLAUDE_CODE_TETHER_LIVE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ChatGPT Codex prompt_cache_breakpoint gating and PXPIPE_GPT_PROFILES override (#357)', () => {
  const prevProfiles = process.env.PXPIPE_GPT_PROFILES;

  afterEach(() => {
    if (prevProfiles === undefined) delete process.env.PXPIPE_GPT_PROFILES;
    else process.env.PXPIPE_GPT_PROFILES = prevProfiles;
  });

  const collectBreakpoints = (payload: Record<string, unknown>): unknown[] => {
    const found: unknown[] = [];
    const input = Array.isArray(payload.input) ? payload.input : [];
    for (const item of input) {
      if (!item || typeof item !== 'object' || !('content' in item)) continue;
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part && typeof part === 'object' && 'prompt_cache_breakpoint' in part) {
          found.push(part.prompt_cache_breakpoint);
        }
      }
    }
    return found;
  };

  const makeHistoryPayload = (model = 'gpt-5.6-sol'): string => {
    const input: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 16; i++) {
      input.push({ role: 'user', content: [{ type: 'input_text', text: `User turn ${i}: ${'alpha '.repeat(250)}` }] });
      input.push({ role: 'assistant', content: [{ type: 'output_text', text: `Assistant turn ${i}: ${'beta '.repeat(250)}` }] });
    }
    input.push({ role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: pxpipe OK' }] });
    return JSON.stringify({
      model,
      stream: true,
      instructions: 'You are Codex, an engineering assistant. '.repeat(250),
      input,
    });
  };

  it('omits prompt_cache_breakpoint on /backend-api/codex/responses (slab and collapsed history) while keeping it on /v1/responses', async () => {
    const seenBodies: Record<string, Record<string, unknown>> = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const raw = init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === 'string'
          ? init.body
          : '';
      seenBodies[url] = JSON.parse(raw) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: 'resp_357', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const proxy = createProxy({
      transform: { compress: true },
      gzipUpstream: false,
    });

    const body = makeHistoryPayload('gpt-5.6-sol');

    const codexRes = await proxy(new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CHATGPT_JWT}` },
      body,
    }));
    expect(codexRes.status).toBe(200);

    const apiRes = await proxy(new Request('http://127.0.0.1:47821/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-proj-example' },
      body,
    }));
    expect(apiRes.status).toBe(200);

    const codexBody = seenBodies['https://chatgpt.com/backend-api/codex/responses'];
    const apiBody = seenBodies['https://api.openai.com/v1/responses'];
    expect(codexBody).toBeDefined();
    expect(apiBody).toBeDefined();

    // Both requests must actually compress (render images) so the endMarker/history paths ran.
    expect(JSON.stringify(codexBody)).toContain('data:image/png;base64,');
    expect(JSON.stringify(apiBody)).toContain('data:image/png;base64,');

    // ChatGPT Codex must NOT receive prompt_cache_breakpoint anywhere; OpenAI API must keep it.
    expect(collectBreakpoints(codexBody!)).toEqual([]);
    expect(collectBreakpoints(apiBody!).length).toBeGreaterThanOrEqual(1);
    expect(collectBreakpoints(apiBody!)[0]).toEqual({ mode: 'explicit' });
  });

  it('omits prompt_cache_breakpoint on /backend-api/codex/responses even with an explicit custom OPENAI_UPSTREAM', async () => {
    process.env.PXPIPE_MODELS = 'gpt-5.6-sol,gpt-6-astra';
    let seenBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const raw = init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === 'string'
          ? init.body
          : '';
      seenBody = JSON.parse(raw) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: 'resp_357_gw', output: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const proxy = createProxy({
      openAIUpstream: 'https://codex-gateway.internal',
      transform: { compress: true },
      gzipUpstream: false,
    });

    const res = await proxy(new Request('http://127.0.0.1:47821/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CHATGPT_JWT}` },
      body: makeHistoryPayload('gpt-6-astra'),
    }));
    expect(res.status).toBe(200);
    expect(seenBody).toBeDefined();
    expect(JSON.stringify(seenBody)).toContain('data:image/png;base64,');
    expect(collectBreakpoints(seenBody!)).toEqual([]);
  });

  it('honors PXPIPE_GPT_PROFILES cacheBreakpoints override on transformOpenAIResponses', async () => {
    const raw = new TextEncoder().encode(makeHistoryPayload('gpt-5.6-sol'));

    delete process.env.PXPIPE_GPT_PROFILES;
    const defaultOut = await transformOpenAIResponses(raw, { compress: true });
    expect(defaultOut.info.compressed).toBe(true);
    const defaultParsed = JSON.parse(new TextDecoder().decode(defaultOut.body)) as Record<string, unknown>;
    expect(collectBreakpoints(defaultParsed).length).toBeGreaterThanOrEqual(1);

    process.env.PXPIPE_GPT_PROFILES = JSON.stringify({
      'gpt-5.6-sol': { cacheBreakpoints: false },
    });
    const disabledOut = await transformOpenAIResponses(raw, { compress: true });
    expect(disabledOut.info.compressed).toBe(true);
    const disabledParsed = JSON.parse(new TextDecoder().decode(disabledOut.body)) as Record<string, unknown>;
    expect(collectBreakpoints(disabledParsed)).toEqual([]);

    // Non-boolean value must be ignored and fall back to base profile default (true).
    process.env.PXPIPE_GPT_PROFILES = JSON.stringify({
      'gpt-5.6-sol': { cacheBreakpoints: 'nope' },
    });
    const invalidOut = await transformOpenAIResponses(raw, { compress: true });
    expect(invalidOut.info.compressed).toBe(true);
    const invalidParsed = JSON.parse(new TextDecoder().decode(invalidOut.body)) as Record<string, unknown>;
    expect(collectBreakpoints(invalidParsed).length).toBeGreaterThanOrEqual(1);
  });
});
