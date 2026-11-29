import * as zlib from 'node:zlib';

import type { DecompressRequestResult } from './core/proxy.js';

type SyncDecompressor = (input: Uint8Array, opts: { maxOutputLength: number }) => Buffer;

function resolveNodeDecompressor(encoding: string): SyncDecompressor | null {
  const mod = zlib as unknown as Record<string, unknown>;
  if (encoding === 'zstd' && typeof mod.zstdDecompressSync === 'function') {
    return mod.zstdDecompressSync as SyncDecompressor;
  }
  if (encoding === 'br' && typeof mod.brotliDecompressSync === 'function') {
    return mod.brotliDecompressSync as SyncDecompressor;
  }
  return null;
}

/**
 * Bounded Node-side inbound request body decompression for encodings that the
 * Web Standards `DecompressionStream` does not support (`zstd` from Codex CLI
 * on ChatGPT-auth HTTP requests, plus `br`). Enforces `maxBytes` via zlib's
 * `maxOutputLength` so a compressed bomb cannot exhaust host memory, and fails
 * closed with `unsupported` on older Node builds lacking `zstdDecompressSync`.
 */
export function decompressNodeRequestBody(
  encoding: string,
  body: Uint8Array,
  maxBytes: number,
): DecompressRequestResult {
  const fn = resolveNodeDecompressor(encoding);
  if (!fn) return { ok: false, reason: 'unsupported' };
  try {
    const out = fn(body, { maxOutputLength: maxBytes });
    return {
      ok: true,
      bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: false, reason: 'invalid' };
  }
}
