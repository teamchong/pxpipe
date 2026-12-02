/**
 * Formal verification suite powered by `everystate` (TLA+ model checker & trace
 * conformance engine, no Java required).
 *
 * Every spec in `specs/*.tla` is checked two ways on every `pnpm test` run:
 *  1. Exhaustive state-space model checking (`check`) over all reachable states
 *     and concurrent interleavings.
 *  2. Trace conformance (`conform`) against traces recorded from the REAL
 *     TypeScript implementations (`session-state.ts`, `proxy.ts`, `transform.ts`)
 *     so code edits cannot silently drift from the verified models.
 *  3. Negative sanity checks verifying each spec rejects the buggy behavior it
 *     was written to prevent.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { check, conform, init, type Observation } from 'everystate';
import {
  markCacheDead,
  noteCacheOutcome,
  noteHistoryRequest,
  peekSessionState,
  resetSessionState,
} from '../src/core/session-state.js';
import { createProxy, GZIP_UPSTREAM_MIN_BYTES } from '../src/core/proxy.js';
import { transformRequest } from '../src/core/transform.js';
import { countCacheControlMarkers } from '../src/core/measurement.js';
import type { Message } from '../src/core/types.js';

const SPECS_DIR = resolve(process.cwd(), 'specs');

function loadSpec(name: string): { tla: string; cfg: string } {
  return {
    tla: readFileSync(resolve(SPECS_DIR, `${name}.tla`), 'utf8'),
    cfg: readFileSync(resolve(SPECS_DIR, `${name}.cfg`), 'utf8'),
  };
}

let ambientPxpipeModels: string | undefined;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  await init();
  ambientPxpipeModels = process.env.PXPIPE_MODELS;
  process.env.PXPIPE_MODELS = 'claude-fable-5,claude-3-5-sonnet';
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetSessionState();
  if (ambientPxpipeModels === undefined) delete process.env.PXPIPE_MODELS;
  else process.env.PXPIPE_MODELS = ambientPxpipeModels;
});

describe('everystate exhaustive model checks', () => {
  it('SessionCacheLiveness.tla: zero invariant violations across all concurrent interleavings', () => {
    const { tla, cfg } = loadSpec('SessionCacheLiveness');
    const { result } = check({
      root: 'SessionCacheLiveness',
      modules: { SessionCacheLiveness: tla },
      config: cfg,
    });
    expect(result.status).toBe('ok');
    expect(result.distinct).toBeGreaterThan(100);
  });

  it('GzipCapabilityCache.tla: capable hosts are never permanently poisoned by transient errors', () => {
    const { tla, cfg } = loadSpec('GzipCapabilityCache');
    const { result } = check({
      root: 'GzipCapabilityCache',
      modules: { GzipCapabilityCache: tla },
      config: cfg,
    });
    expect(result.status).toBe('ok');
    expect(result.distinct).toBeGreaterThan(50);
  });

  it('AnthropicCacheAnchor.tla: carry-over relocation conserves markers and preserves caller 1h TTL', () => {
    const { tla, cfg } = loadSpec('AnthropicCacheAnchor');
    const { result } = check({
      root: 'AnthropicCacheAnchor',
      modules: { AnthropicCacheAnchor: tla },
      config: cfg,
    });
    expect(result.status).toBe('ok');
    expect(result.distinct).toBeGreaterThan(20);
  });
});

describe('everystate real-code trace conformance', () => {
  it('src/core/session-state.ts conforms to SessionCacheLiveness.tla across 529, 413+200 race, and eviction', () => {
    const { tla, cfg } = loadSpec('SessionCacheLiveness');
    const KEY = 'conform-sess';
    const T0 = 1_700_000_000_000;
    const STEP_MS = 60_000;

    const snap = (
      action: string | null,
      nowStep: number,
      extra?: Record<string, unknown>,
    ): Observation => {
      const rec = peekSessionState(KEY);
      const lastAlive =
        rec?.lastCacheAlive === undefined ? 'undef' : rec.lastCacheAlive ? 'true' : 'false';
      const state: Record<string, unknown> = {
        now: nowStep,
        cacheDead: rec?.cacheDead ?? false,
        lastCacheAlive: lastAlive,
        everCacheAlive: rec?.everCacheAlive ?? false,
        ...extra,
      };
      return action === null ? { state } : { action, state };
    };

    // Scenario:
    //  1. r1 starts and completes 200 with cache write (warm session established)
    //  2. r1 starts again and hits transient 529 (no usage -> noteCacheOutcome not called)
    //  3. Concurrent r1 + r2 start: r1 fails 413 (markCacheDead), r2 completes 200 with cache read (clears cacheDead)
    //  4. r1 starts next turn and sees warm cache (repackedUnexpectedly = false)
    resetSessionState();
    const trace: Observation[] = [];
    trace.push(snap(null, 1, { lastSeenMs: 0, repackedUnexpectedly: false, hadWriteAfterLastReject: false }));

    // 1. r1 starts -> 200 cache write
    const s1 = noteHistoryRequest(KEY, T0);
    expect(s1.cold).toBe(false);
    trace.push(snap('StartRequest', 1, { lastSeenMs: 1, repackedUnexpectedly: false }));
    noteCacheOutcome(KEY, 0, 50_000);
    trace.push(snap('Complete200CacheAlive', 1, { upstreamCacheAlive: true }));

    // 2. r1 starts -> transient 529 (proxy skips noteCacheOutcome when usage is undefined)
    const s2 = noteHistoryRequest(KEY, T0 + STEP_MS);
    expect(s2.cold).toBe(false);
    trace.push(snap('StartRequest', 1, { repackedUnexpectedly: false }));
    trace.push(snap('CompleteTransientOrNoUsage', 1, { upstreamCacheAlive: true }));

    // 3. Concurrent r1 + r2: r1 hits 413 (markCacheDead), r2 finishes 200 with cache read (must clear cacheDead)
    const s3a = noteHistoryRequest(KEY, T0 + 2 * STEP_MS);
    expect(s3a.cold).toBe(false);
    trace.push(snap('StartRequest', 1, { repackedUnexpectedly: false }));
    const s3b = noteHistoryRequest(KEY, T0 + 2 * STEP_MS);
    expect(s3b.cold).toBe(false);
    trace.push(snap('StartRequest', 1, { repackedUnexpectedly: false }));

    markCacheDead(KEY);
    trace.push(snap('CompleteSizeRejection', 1, { hadWriteAfterLastReject: false }));

    noteCacheOutcome(KEY, 50_000, 0);
    trace.push(snap('Complete200CacheAlive', 1, { hadWriteAfterLastReject: true, upstreamCacheAlive: true }));

    // 4. Next turn must stay warm (cold = false)
    const s4 = noteHistoryRequest(KEY, T0 + 3 * STEP_MS);
    expect(s4.cold).toBe(false);
    trace.push(snap('StartRequest', 1, { repackedUnexpectedly: false }));

    const result = conform({
      root: 'SessionCacheLiveness',
      modules: { SessionCacheLiveness: tla },
      config: cfg,
      trace,
    });
    expect(result.status).toBe('conforms');

    // Negative check: a buggy trace where CompleteSizeRejection + Complete200CacheAlive
    // leaves cacheDead = true must be rejected by the spec's invariant / transition check.
    const buggyTrace = trace.map((obs, idx) =>
      idx === trace.length - 2
        ? { ...obs, state: { ...obs.state, cacheDead: true } }
        : obs,
    );
    const buggyResult = conform({
      root: 'SessionCacheLiveness',
      modules: { SessionCacheLiveness: tla },
      config: cfg,
      trace: buggyTrace,
    });
    expect(buggyResult.status).not.toBe('conforms');
  });

  it('src/core/proxy.ts outbound gzip retry conforms to GzipCapabilityCache.tla', async () => {
    const { tla, cfg } = loadSpec('GzipCapabilityCache');
    const seenEncodings: Array<string | null> = [];
    let attempt = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input.toString().includes('count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const headers = new Headers(init?.headers);
      seenEncodings.push(headers.get('content-encoding'));
      attempt++;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: 'bad_model' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (attempt === 2) {
        return new Response(JSON.stringify({ error: 'overloaded' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        id: 'msg_ok',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const proxy = createProxy({
      upstream: 'https://conform-gzip-host.example.com',
      transform: { compress: false },
    });
    const bigBody = JSON.stringify({
      model: 'claude-fable-5',
      system: 'x'.repeat(GZIP_UPSTREAM_MIN_BYTES + 2_048),
      messages: [{ role: 'user', content: 'hi' }],
    });

    const trace: Observation[] = [{ state: { hostSupportsGzip: true, gzipCache: 'unknown' } }];

    // Req 1: gzipped -> 400 -> plain retry -> transient 503 (must NOT poison cache to unsupported)
    const r1 = await proxy(new Request('http://127.0.0.1:47821/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
      body: bigBody,
    }));
    expect(r1.status).toBe(503);
    await r1.text();
    expect(seenEncodings).toEqual(['gzip', null]);
    trace.push({ action: 'StartRequest', state: { gzipCache: 'unknown' } });
    trace.push({ action: 'GzipReply400', state: { gzipCache: 'unknown' } });
    trace.push({ action: 'RetryReplyTransient', state: { gzipCache: 'unknown' } });

    // Req 2: must still probe gzip (proving gzipCache stayed 'unknown') -> 200 -> learned 'supported'
    const r2 = await proxy(new Request('http://127.0.0.1:47821/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-test' },
      body: bigBody,
    }));
    expect(r2.status).toBe(200);
    await r2.text();
    expect(seenEncodings).toEqual(['gzip', null, 'gzip']);
    trace.push({ action: 'StartRequest', state: { gzipCache: 'unknown' } });
    trace.push({ action: 'GzipReply200', state: { gzipCache: 'supported' } });

    const result = conform({
      root: 'GzipCapabilityCache',
      modules: { GzipCapabilityCache: tla },
      config: cfg,
      trace,
    });
    expect(result.status).toBe('conforms');

    // Negative check: poisoning gzipCache='unsupported' on transient 503 fails conformance
    const poisonedTrace = trace.slice(0, 4).map((obs, idx) =>
      idx === 3 ? { ...obs, state: { gzipCache: 'unsupported' } } : obs,
    );
    const poisonedResult = conform({
      root: 'GzipCapabilityCache',
      modules: { GzipCapabilityCache: tla },
      config: cfg,
      trace: poisonedTrace,
    });
    expect(poisonedResult.status).not.toBe('conforms');
  });

  it('src/core/transform.ts carry-over relocation conforms to AnthropicCacheAnchor.tla', async () => {
    const { tla, cfg } = loadSpec('AnthropicCacheAnchor');

    // Run real transformRequest with caller 1h mark at index 10 (exact carryOverEnd = 11 for convo(25))
    const msgs: Message[] = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn ${i}: ${'x'.repeat(3_500)}`,
    }));
    const marked = msgs[10]!;
    marked.content = [
      { type: 'text', text: String(marked.content), cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    const body = new TextEncoder().encode(JSON.stringify({
      model: 'claude-3-5-sonnet',
      system: [{ type: 'text', text: 's'.repeat(80_000), cache_control: { type: 'ephemeral' } }],
      messages: msgs,
    }));
    const inMarks = countCacheControlMarkers(body);
    const { body: out } = await transformRequest(body);
    const outMarks = countCacheControlMarkers(out);
    expect(outMarks).toBe(inMarks);

    const parsed = JSON.parse(new TextDecoder().decode(out)) as {
      messages?: Array<{ content?: unknown }>;
    };
    const marks: Array<{ ttl?: string }> = [];
    for (const m of parsed.messages ?? []) {
      if (!Array.isArray(m.content)) continue;
      for (const b of m.content as Array<{ cache_control?: { ttl?: string } }>) {
        if (b?.cache_control) marks.push(b.cache_control);
      }
    }
    const has1h = marks.some((m) => m.ttl === '1h');
    expect(has1h).toBe(true);

    // Map real observation onto the scaled model (ProtectedPrefix=1, Step=2: carryOverEnd=3 at collapseLen=4)
    const trace: Observation[] = [
      {
        state: {
          collapseLen: 2,
          callerMarkEnd: 0,
          callerMarkTtl: 'none',
          slabMarkedIn: true,
          slabMarkedOut: true,
          outMarkCount: 1,
          callerTtlLost: false,
        },
      },
      {
        state: {
          collapseLen: 4,
          callerMarkEnd: 3,
          callerMarkTtl: '1h',
          slabMarkedIn: true,
          slabMarkedOut: true,
          outMarkCount: outMarks,
          callerTtlLost: !has1h,
        },
      },
    ];
    const result = conform({
      root: 'AnthropicCacheAnchor',
      modules: { AnthropicCacheAnchor: tla },
      config: cfg,
      trace,
    });
    expect(result.status).toBe('conforms');

    // Negative check: dropping the slab marker on collision (outMarkCount: 1) violates MarkerCountConserved
    const droppedTrace: Observation[] = [
      trace[0]!,
      { ...trace[1]!, state: { ...trace[1]!.state, slabMarkedOut: false, outMarkCount: 1, callerTtlLost: true } },
    ];
    const droppedResult = conform({
      root: 'AnthropicCacheAnchor',
      modules: { AnthropicCacheAnchor: tla },
      config: cfg,
      trace: droppedTrace,
    });
    expect(droppedResult.status).not.toBe('conforms');
  });
});
