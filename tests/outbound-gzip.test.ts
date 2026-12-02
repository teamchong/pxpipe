/**
 * Automatic outbound gzip compression for large JSON POST bodies with
 * loopback skip, one-shot uncompressed fallback on 415/400/422, and
 * per-endpoint capability caching.
 */
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createProxy,
  GZIP_UPSTREAM_MIN_BYTES,
  gzipCapabilityKey,
  shouldGzipUpstreamRequest,
  type ProxyEvent,
} from '../src/core/proxy.js';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('gzipCapabilityKey', () => {
  it('normalizes model paths and keeps distinct gateway routes separate', () => {
    expect(gzipCapabilityKey('https://api.anthropic.com/v1/messages')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(
      gzipCapabilityKey('https://gateway.opencode.cloudflare.dev/openai/responses'),
    ).toBe('https://gateway.opencode.cloudflare.dev/openai/responses');
    expect(
      gzipCapabilityKey(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(
      gzipCapabilityKey(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent',
      ),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models');
  });

  it('returns null for loopback hosts and non-HTTP(S) URLs', () => {
    for (const url of [
      'http://127.0.0.1:49449/v1/messages',
      'http://localhost:8080/v1/responses',
      'http://api.localhost:8080/v1/messages',
      'http://[::1]:49449/v1/messages',
      'http://[::ffff:127.0.0.1]:49449/v1/messages',
      'http://0.0.0.0:49449/v1/messages',
      'ws://gateway.example.com/v1/responses',
      'not-a-url',
    ]) {
      expect(gzipCapabilityKey(url)).toBeNull();
    }
  });
});

describe('shouldGzipUpstreamRequest', () => {
  const bigBody = new Uint8Array(GZIP_UPSTREAM_MIN_BYTES + 1024).fill(65);
  const jsonHeaders = new Headers({ 'content-type': 'application/json' });

  it('enables gzip for large JSON POSTs to any non-loopback HTTP(S) upstream', () => {
    for (const url of [
      'https://api.anthropic.com/v1/messages',
      'https://api.openai.com/v1/responses',
      'https://gateway.opencode.cloudflare.dev/anthropic/v1/messages',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
      'https://cloudcode-pa.googleapis.com/v1internal:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent',
    ]) {
      expect(shouldGzipUpstreamRequest(url, 'POST', jsonHeaders, bigBody)).toBe(true);
    }
  });

  it('skips loopback servers, non-POST, small bodies, non-JSON, and pre-encoded bodies', () => {
    expect(shouldGzipUpstreamRequest('http://127.0.0.1:9999/v1/messages', 'POST', jsonHeaders, bigBody)).toBe(false);
    expect(shouldGzipUpstreamRequest('http://localhost:49449/v1/responses', 'POST', jsonHeaders, bigBody)).toBe(false);
    expect(shouldGzipUpstreamRequest('https://api.anthropic.com/v1/messages', 'GET', jsonHeaders, bigBody)).toBe(false);
    expect(
      shouldGzipUpstreamRequest(
        'https://api.anthropic.com/v1/messages',
        'POST',
        jsonHeaders,
        new Uint8Array(GZIP_UPSTREAM_MIN_BYTES - 1),
      ),
    ).toBe(false);
    expect(
      shouldGzipUpstreamRequest(
        'https://api.anthropic.com/v1/messages',
        'POST',
        new Headers({ 'content-type': 'text/plain' }),
        bigBody,
      ),
    ).toBe(false);
    expect(
      shouldGzipUpstreamRequest(
        'https://api.anthropic.com/v1/messages',
        'POST',
        new Headers({ 'content-type': 'application/json', 'content-encoding': 'gzip' }),
        bigBody,
      ),
    ).toBe(false);
  });
});

function makeLargeAnthropicBody(tag = 'ok'): string {
  const bigText = Array.from(
    { length: 600 },
    (_, i) => `rule_${i}: verify module_${i % 7} config_${i % 13} path=/src/pkg_${i % 9}/item_${i}.ts`,
  ).join('\n');
  return JSON.stringify({
    model: 'claude-fable-5',
    max_tokens: 64,
    system: bigText,
    messages: [{ role: 'user', content: `Say ${tag}` }],
  });
}

function okAnthropicResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 100, output_tokens: 5 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('createProxy automatic outbound gzip', () => {
  it('gzips large JSON POSTs to Anthropic and custom gateways and records wire byte telemetry', async () => {
    const seenEncodings: Array<string | null> = [];
    let capturedBody: Uint8Array | undefined;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const headers = new Headers(init?.headers);
      seenEncodings.push(headers.get('content-encoding'));
      capturedBody = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : undefined;
      return okAnthropicResponse();
    };

    const events: ProxyEvent[] = [];
    const proxy = createProxy({
      upstream: 'https://gateway.example.com',
      transform: { compress: false },
      onRequest: (ev) => {
        events.push(ev);
      },
    });

    const reqBody = makeLargeAnthropicBody();
    const res = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: reqBody,
      }),
    );

    expect(res.status).toBe(200);
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(seenEncodings).toEqual(['gzip']);
    expect(capturedBody).toBeInstanceOf(Uint8Array);
    const inflated = gunzipSync(capturedBody!);
    expect(capturedBody!.byteLength).toBeLessThan(inflated.byteLength);
    const decoded = JSON.parse(inflated.toString('utf8')) as { model: string };
    expect(decoded.model).toBe('claude-fable-5');
    expect(events[0]?.outboundGzip).toBe(true);
    expect(events[0]?.outboundRawBytes).toBe(inflated.byteLength);
    expect(events[0]?.outboundWireBytes).toBe(capturedBody!.byteLength);
  });

  it('gzips large Cloud Code PA /v1internal:streamGenerateContent payloads', async () => {
    let capturedEncoding: string | null = null;
    let capturedBody: Uint8Array | undefined;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedEncoding = headers.get('content-encoding');
      capturedBody = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : undefined;
      return new Response(
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]}}]}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const proxy = createProxy({ transform: { compress: true } });
    const envelope = {
      project: 'test-project',
      model: 'gemini-4-neon-high',
      request: {
        systemInstruction: {
          parts: [
            {
              text: Array.from(
                { length: 600 },
                (_, i) => `gemini_rule_${i}: check service_${i % 11} flag_${i % 17} file=/repo/mod_${i % 37}/f_${i}.ts`,
              ).join('\n'),
            },
          ],
        },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
    };

    const res = await proxy(
      new Request('http://127.0.0.1:47821/v1internal:streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ya29.test-token',
          host: 'daily-cloudcode-pa.googleapis.com',
        },
        body: JSON.stringify(envelope),
      }),
    );

    expect(res.status).toBe(200);
    expect(capturedEncoding).toBe('gzip');
    expect(capturedBody).toBeInstanceOf(Uint8Array);
    const decoded = JSON.parse(gunzipSync(capturedBody!).toString('utf8')) as {
      model: string;
      request: { contents: unknown[] };
    };
    expect(decoded.model).toBe('gemini-4-neon-high');
    expect(Array.isArray(decoded.request.contents)).toBe(true);
  });

  it('falls back uncompressed on 415/400/422 and caches the endpoint as unsupported', async () => {
    for (const rejectStatus of [415, 400, 422] as const) {
      const seenEncodings: Array<string | null> = [];
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input.toString().includes('count_tokens')) {
          return new Response(JSON.stringify({ input_tokens: 100 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const headers = new Headers(init?.headers);
        const enc = headers.get('content-encoding');
        seenEncodings.push(enc);
        if (enc === 'gzip') {
          return new Response(JSON.stringify({ error: 'unsupported encoding' }), {
            status: rejectStatus,
            headers: { 'content-type': 'application/json' },
          });
        }
        return okAnthropicResponse();
      };

      const events: ProxyEvent[] = [];
      const proxy = createProxy({
        upstream: `https://no-gzip-${rejectStatus}.example.com`,
        transform: { compress: false },
        onRequest: (ev) => {
          events.push(ev);
        },
      });

      const body1 = makeLargeAnthropicBody(`t1-${rejectStatus}`);
      const res1 = await proxy(
        new Request('http://127.0.0.1:47821/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
          body: body1,
        }),
      );
      expect(res1.status).toBe(200);
      await res1.text();
      await new Promise((r) => setTimeout(r, 20));
      expect(seenEncodings).toEqual(['gzip', null]);
      expect(events[0]?.outboundGzip).toBe(false);
      expect(events[0]?.outboundWireBytes).toBe(events[0]?.outboundRawBytes);

      // Second turn skips gzip outright with zero extra request.
      const body2 = makeLargeAnthropicBody(`t2-${rejectStatus}`);
      const res2 = await proxy(
        new Request('http://127.0.0.1:47821/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
          body: body2,
        }),
      );
      expect(res2.status).toBe(200);
      await res2.text();
      await new Promise((r) => setTimeout(r, 20));
      expect(seenEncodings).toEqual(['gzip', null, null]);
      expect(events[1]?.outboundGzip).toBeUndefined();
    }
  });

  it('does not blacklist an endpoint on a genuine 400 and does not retry 400 once known supported', async () => {
    const seenEncodings: Array<string | null> = [];
    let failThisTurn = true;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString().includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const headers = new Headers(init?.headers);
      seenEncodings.push(headers.get('content-encoding'));
      if (failThisTurn) {
        return new Response(JSON.stringify({ error: { message: 'bad model' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return okAnthropicResponse();
    };

    const proxy = createProxy({
      upstream: 'https://good-gateway.example.com',
      transform: { compress: false },
    });

    // Turn 1: genuine 400 fails both gzip and uncompressed -> returns 400, does NOT mark unsupported.
    const r1 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('bad1'),
      }),
    );
    expect(r1.status).toBe(400);
    expect(seenEncodings).toEqual(['gzip', null]);

    // Turn 2: succeeds gzipped -> marks endpoint supported.
    failThisTurn = false;
    const r2 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('ok2'),
      }),
    );
    expect(r2.status).toBe(200);
    expect(seenEncodings).toEqual(['gzip', null, 'gzip']);

    // Turn 3: another genuine 400 on a now-known-supported endpoint -> no retry.
    failThisTurn = true;
    const r3 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('bad3'),
      }),
    );
    expect(r3.status).toBe(400);
    expect(seenEncodings).toEqual(['gzip', null, 'gzip', 'gzip']);
  });
  it('does not poison gzip capability cache when a 400 retry hits a transient 503/429', async () => {
    const seenEncodings: Array<string | null> = [];
    let attempt = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString().includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      seenEncodings.push(new Headers(init?.headers).get('content-encoding'));
      attempt++;
      if (attempt === 1) {
        // Genuine 400 on first gzipped request before host is known supported
        return new Response(JSON.stringify({ error: 'bad_model' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 2) {
        // Uncompressed retry hits a transient 503 (or 529/429)
        return new Response(JSON.stringify({ error: 'overloaded' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return okAnthropicResponse();
    };

    const proxy = createProxy({
      upstream: 'https://transient-retry-gateway.example.com',
      transform: { compress: false },
    });

    const r1 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('bad-then-503'),
      }),
    );
    expect(r1.status).toBe(503);

    // Next request must STILL attempt gzip (host was never proven unsupported).
    const r2 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('ok-after-503'),
      }),
    );
    expect(r2.status).toBe(200);
    expect(seenEncodings).toEqual(['gzip', null, 'gzip']);
  });

  it('does not poison gzip capability cache when a 415 retry hits a transient 429/503, but does on 400', async () => {
    const seenEncodings: Array<string | null> = [];
    let attempt = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString().includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      seenEncodings.push(new Headers(init?.headers).get('content-encoding'));
      attempt++;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: 'unsupported encoding' }), {
          status: 415,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 2) {
        // Transient 429 on retry: still inconclusive
        return new Response(JSON.stringify({ error: 'rate limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 3) {
        return new Response(JSON.stringify({ error: 'unsupported encoding' }), {
          status: 415,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 4) {
        // Non-transient 400 after 415 proves Content-Encoding was rejected
        return new Response(JSON.stringify({ error: 'bad request' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return okAnthropicResponse();
    };

    const proxy = createProxy({
      upstream: 'https://strict-415-gateway.example.com',
      transform: { compress: false },
    });

    const r1 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('415-then-429'),
      }),
    );
    expect(r1.status).toBe(429);

    // 415 -> 429 did not cache unsupported, so turn 2 still probes gzip;
    // then 415 -> 400 proves 415 was real and caches unsupported.
    const r2 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('415-then-400'),
      }),
    );
    expect(r2.status).toBe(400);

    // Turn 3 skips gzip outright because turn 2 cached unsupported.
    const r3 = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('plain-after-415-400'),
      }),
    );
    expect(r3.status).toBe(200);
    expect(seenEncodings).toEqual(['gzip', null, 'gzip', null, null]);
  });
  it('skips gzip for loopback upstreams and when gzipUpstream is false (Workers)', async () => {
    const seenEncodings: Array<string | null> = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString().includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      seenEncodings.push(new Headers(init?.headers).get('content-encoding'));
      return okAnthropicResponse();
    };

    const loopbackProxy = createProxy({
      upstream: 'http://127.0.0.1:49449',
      transform: { compress: false },
    });
    const r1 = await loopbackProxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('loopback'),
      }),
    );
    expect(r1.status).toBe(200);

    const workerProxy = createProxy({
      upstream: 'https://api.anthropic.com',
      gzipUpstream: false,
      transform: { compress: false },
    });
    const r2 = await workerProxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
        body: makeLargeAnthropicBody('worker'),
      }),
    );
    expect(r2.status).toBe(200);
    expect(seenEncodings).toEqual([null, null]);
  });
});
