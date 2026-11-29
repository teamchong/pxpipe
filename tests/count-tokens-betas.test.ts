import { afterEach, describe, expect, it } from 'vitest';
import {
  formatCountTokensHttpError,
  parseRejectedBetas,
  rememberRejectedBeta,
  resetCountTokensRejectedBetasForTests,
} from '../src/core/proxy.js';

afterEach(() => {
  resetCountTokensRejectedBetasForTests();
});

describe('parseRejectedBetas', () => {
  it('extracts the beta count_tokens rejected', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          'Unexpected value(s) `tool-provenance-2026-10-26` for the `anthropic-beta` header. Please consult our documentation.',
      },
    });
    expect(parseRejectedBetas(body)).toEqual(['tool-provenance-2026-10-26']);
  });

  it('extracts several betas', () => {
    const msg = '{"error":{"message":"Unexpected value(s) `a-1`, `b-2` for the `anthropic-beta` header."}}';
    expect(parseRejectedBetas(msg)).toEqual(['a-1', 'b-2']);
  });

  it('returns nothing for unrelated 400s', () => {
    expect(parseRejectedBetas('{"error":{"message":"messages: field required"}}')).toEqual([]);
    expect(parseRejectedBetas('not json')).toEqual([]);
  });
});

describe('rememberRejectedBeta', () => {
  it('caps tracked betas at 64 entries with FIFO eviction', () => {
    for (let i = 0; i < 64; i++) {
      expect(rememberRejectedBeta(`beta-${i}`)).toBe(true);
    }
    expect(rememberRejectedBeta('beta-0')).toBe(false);
    // Adding a 65th evicts beta-0 so it can be learned again later.
    expect(rememberRejectedBeta('beta-64')).toBe(true);
    expect(rememberRejectedBeta('beta-0')).toBe(true);
  });
});

describe('formatCountTokensHttpError', () => {
  it('keeps status and structured error.type without echoing raw upstream text', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'secret-token-or-request-snippet-must-not-be-logged',
      },
    });
    expect(formatCountTokensHttpError(401, body)).toBe('http_401:authentication_error');
  });

  it('falls back to status-only for non-JSON or unsafe error types', () => {
    expect(formatCountTokensHttpError(502, '<html>upstream proxy body</html>')).toBe('http_502');
    expect(
      formatCountTokensHttpError(400, JSON.stringify({ error: { type: 'bad type with spaces' } })),
    ).toBe('http_400');
  });
});
