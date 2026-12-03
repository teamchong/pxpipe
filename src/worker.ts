/**
 * Cloudflare Workers entrypoint. Identical proxy logic to the Node build,
 * just wired up through the Worker `fetch` export.
 *
 * Deploy:
 *   npx wrangler deploy
 *
 * Dev:
 *   npx wrangler dev
 *
 * Config lives in wrangler.toml.
 */

import type { ExecutionContext } from '@cloudflare/workers-types';
import { createProxy, resolveTrustAdjacentToolRoundsEnv, type ProxyConfig } from './core/proxy.js';
import type { TransformOptions } from './core/transform.js';
import { toTrackEvent, JsonLogTracker, noopTracker, type Tracker } from './core/tracker.js';
import { setAllowedModelBases } from './core/applicability.js';
import { setRenderCacheMaxBytes } from './core/render.js';

/** Invalid PXPIPE_TRUST_ADJACENT_TOOL_ROUNDS values already warned about in this isolate. */
const warnedTrustAdjacentRaw = new Set<string>();

export interface Env {
  /** Optional single upstream base for every API family. Family-specific env vars override it. */
  PXPIPE_UPSTREAM?: string;
  ANTHROPIC_UPSTREAM?: string;
  /** Optional override — if set, replaces whatever x-api-key the client sent. */
  ANTHROPIC_API_KEY?: string;
  OPENAI_UPSTREAM?: string;
  /** Optional override — if set, replaces whatever Authorization the client sent. */
  OPENAI_API_KEY?: string;
  OPENAI_MODELS?: string;
  CLOUDFLARE_MODELS?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  COMPRESS?: string;
  COMPRESS_TOOLS?: string;
  COMPRESS_TOOL_RESULTS?: string;
  MIN_COMPRESS_CHARS?: string;
  MIN_TOOL_RESULT_CHARS?: string;
  COLS?: string;
  /** Comma-separated model bases eligible for compression. */
  PXPIPE_MODELS?: string;
  /** Ceiling on a buffered inbound request body, in bytes. A Worker is publicly
   *  reachable by default, so this is the setting that keeps one caller from
   *  choosing the isolate's memory ceiling. Unset uses the core 16 MiB default;
   *  a non-numeric or non-positive value is ignored rather than obeyed. */
  PXPIPE_MAX_REQUEST_BYTES?: string;
  /** When "0" / "false", disable per-request event JSON logs. Default-on.
   *  Cloudflare ingests console.log as Workers Logs; pipe via Logpush to
   *  R2/S3 for the same JSONL shape Node writes to disk. */
  PXPIPE_TRACK?: string;
  /** "1" lets history collapse split adjacent tool call/result pairs for every
   *  client; "0" never. Unset decides per request from the client headers (on
   *  only for Claude Code: `claude-cli/*` UA + `x-app: cli`). Same semantics as the Node host. */
  PXPIPE_TRUST_ADJACENT_TOOL_ROUNDS?: string;
  /** Max bytes of rendered pages held in memory, or "0" to disable the cache.
   *  Unset uses the core edge default (8 MiB), which is deliberately far below
   *  the Node default: a Worker isolate has ~128 MiB for the request body, the
   *  decoded atlases, the framebuffers and the compressor as well. Bindings are
   *  not visible to core at module-init time, so this is applied per request via
   *  `setRenderCacheMaxBytes`. A negative or non-numeric value is ignored rather
   *  than obeyed; `0` is a real setting and must not be read as "unset". */
  PXPIPE_RENDER_CACHE_BYTES?: string;
  /** Shared secret callers must present via the `x-pxpipe-secret` header
   *  whenever an API-key override is configured. Without this gate a
   *  discovered workers.dev URL is an open key-spender: the Worker would
   *  attach your key to any stranger's request. Set with:
   *    npx wrangler secret put PXPIPE_WORKER_SECRET */
  PXPIPE_WORKER_SECRET?: string;
}

/** Compare SHA-256 digests instead of the raw strings so the comparison
 *  can't leak a prefix-match timing signal. */
async function secretsMatch(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= (va[i] ?? 0) ^ (vb[i] ?? 0);
  return diff === 0;
}

const truthy = (v: string | undefined, fallback: boolean): boolean =>
  v == null ? fallback : v === '1' || v.toLowerCase() === 'true';

/** Parse a positive whole number, or undefined for anything else. Used for limits
 *  where a broken value must not read as "unlimited". */
const positiveInt = (v: string | undefined): number | undefined => {
  const raw = v?.trim();
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

/** Same shape as `positiveInt` but admits 0, because for the render cache budget 0 is
 *  a real instruction ("disable") rather than a broken value to fall back from. */
const nonNegativeInt = (v: string | undefined): number | undefined => {
  const raw = v?.trim();
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const configuredModels = env.PXPIPE_MODELS?.trim();
    setAllowedModelBases(
      configuredModels === undefined || configuredModels === ''
        ? null
        : /^(0|false|no|off|none)$/i.test(configuredModels)
          ? []
          : configuredModels.split(',').map((model) => model.trim()).filter(Boolean),
    );
    // Bindings only exist inside `fetch`, so the render cache budget is applied here
    // rather than at module init the way the Node host does it. Cheap and idempotent:
    // assigning the same value evicts nothing. Left unset, core keeps its edge default.
    const renderCacheBytes = nonNegativeInt(env.PXPIPE_RENDER_CACHE_BYTES);
    if (renderCacheBytes !== undefined) setRenderCacheMaxBytes(renderCacheBytes);
    // ── Caller auth ────────────────────────────────────────────────────
    // If this deployment injects API keys, never serve anonymous callers:
    // workers.dev URLs are discoverable, and without this gate anyone who
    // finds the URL spends this deployment's API credits.
    if (env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || env.CLOUDFLARE_API_TOKEN) {
      if (!env.PXPIPE_WORKER_SECRET) {
        return new Response(
          JSON.stringify({
            error:
              'refusing to proxy: an API key override is configured but PXPIPE_WORKER_SECRET is not, ' +
              'which would let anyone who finds this URL spend the configured key. ' +
              'Run `npx wrangler secret put PXPIPE_WORKER_SECRET` and send the value as the x-pxpipe-secret header.',
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        );
      }
      const presented = req.headers.get('x-pxpipe-secret') ?? '';
      if (!(await secretsMatch(presented, env.PXPIPE_WORKER_SECRET))) {
        return new Response(
          JSON.stringify({ error: 'missing or invalid x-pxpipe-secret header' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      // Don't forward the shared secret upstream.
      req = new Request(req);
      req.headers.delete('x-pxpipe-secret');
    }

    const transform: TransformOptions = {
      compress: truthy(env.COMPRESS, true),
      compressTools: truthy(env.COMPRESS_TOOLS, true),
      compressToolResults: truthy(env.COMPRESS_TOOL_RESULTS, true),
      minCompressChars: env.MIN_COMPRESS_CHARS ? Number(env.MIN_COMPRESS_CHARS) : 2000,
      // No floors — the content-aware `isCompressionProfitable()` gate
      // decides per-block based on actual pixel cost vs text cost. Host
      // can still set a floor via env if they want observability buckets
      // (e.g. MIN_TOOL_RESULT_CHARS=200 to skip absurdly small dumps).
      minToolResultChars: env.MIN_TOOL_RESULT_CHARS ? Number(env.MIN_TOOL_RESULT_CHARS) : 0,
      // Omit by default so OpenAI-shaped requests use their exact model profile;
      // COLS remains an explicit operator override for every family.
      ...(env.COLS ? { cols: Number(env.COLS) } : {}),
    };
    // An explicit value wins over the per-request client-header guess in
    // withClientToolRoundShape(); an unrecognized one falls back to it.
    // env is only reachable per request, so warn once per isolate and raw value
    // instead of on every request (Workers Logs expects one JSON line per event).
    const trustAdjacentRaw = env.PXPIPE_TRUST_ADJACENT_TOOL_ROUNDS;
    const trustAdjacent = resolveTrustAdjacentToolRoundsEnv(trustAdjacentRaw);
    if (trustAdjacent.warning && !warnedTrustAdjacentRaw.has(trustAdjacentRaw ?? '')) {
      warnedTrustAdjacentRaw.add(trustAdjacentRaw ?? '');
      console.warn(trustAdjacent.warning);
    }
    if (trustAdjacent.value !== undefined) {
      transform.separateAdjacentToolPairs = trustAdjacent.value;
    }
    const trackingOn = truthy(env.PXPIPE_TRACK, true);
    // Workers Logs ingests stdout as separate log lines. Emit one JSON line
    // per event so downstream (Logpush → R2/S3) reads the same JSONL shape
    // the Node host writes to disk.
    const tracker: Tracker = trackingOn ? new JsonLogTracker((s) => console.log(s)) : noopTracker;

    const sharedUpstream = env.PXPIPE_UPSTREAM;
    const parseModels = (value: string | undefined): string[] | undefined =>
      value === undefined ? undefined : value.split(',').map((model) => model.trim()).filter(Boolean);
    const cfAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
    const cloudflareUpstream = cfAccount && cfToken
      ? `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1`
      : undefined;
    const config: ProxyConfig = {
      upstream: env.ANTHROPIC_UPSTREAM ?? sharedUpstream ?? 'https://api.anthropic.com',
      apiKey: env.ANTHROPIC_API_KEY,
      openAIUpstream: env.OPENAI_UPSTREAM ?? sharedUpstream,
      openAIApiKey: env.OPENAI_API_KEY,
      cloudflareUpstream,
      cloudflareApiKey: cfToken,
      openAIModels: parseModels(env.OPENAI_MODELS),
      cloudflareModels: parseModels(env.CLOUDFLARE_MODELS),
      // Workers sit on a datacenter backbone with tight CPU budgets, where
      // gzipping multi-MB PNG payloads burns CPU to save <1ms of egress.
      gzipUpstream: false,
      // unparseable value is dropped here and the core default applies.
      ...(positiveInt(env.PXPIPE_MAX_REQUEST_BYTES) !== undefined
        ? { maxRequestBytes: positiveInt(env.PXPIPE_MAX_REQUEST_BYTES) }
        : {}),
      transform,
      onRequest: (e) => {
        // Terse human-readable line (separate from the JSON event below;
        // shows up in `wrangler tail`).
        const tag = e.info?.compressed
          ? `compressed ${e.info.origChars}ch → ${e.info.imageCount}img/${e.info.imageBytes}B`
          : e.info?.reason
            ? e.info.reason === 'unsupported_model' && e.model
              ? `skip(unsupported=${e.model})`
              : `skip(${e.info.reason})`
            : '';
        const cacheRead = e.usage?.cache_read_input_tokens ?? 0;
        console.log(`${e.method} ${e.path} → ${e.status} (${e.durationMs}ms) ${tag} cache_read=${cacheRead}`);

        if (e.info?.unknownStaticTags && e.info.unknownStaticTags.length > 0) {
          console.warn(
            `[pxpipe warn] unknown tag(s) in static slab: ${e.info.unknownStaticTags.join(', ')}`,
          );
        }

        tracker.emit(toTrackEvent(e));
      },
    };
    const handle = createProxy(config);
    return handle(req);
  },
};
