import { describe, expect, it } from 'vitest';
import { safeSlice, toWellFormed, stringifyWellFormed } from '../src/core/text-safe.js';
import { collapseHistory } from '../src/core/history.js';
import { transformRequest, isCompressionProfitable } from '../src/core/transform.js';
import { foldPins } from '../src/core/pin.js';
import { buildLiveRequestGuard } from '../src/core/openai.js';
import type { Message } from '../src/core/types.js';

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// JSON.stringify escapes a lone surrogate as \udXXX, so check serialized text with this.
const LONE_ESCAPED = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
const EMOJI = '🟢'; // U+1F7E2, 2 UTF-16 units

describe('safeSlice / toWellFormed', () => {
  it('never splits a pair at either boundary', () => {
    const s = 'a' + EMOJI + 'b'; // a, hi, lo, b
    expect(safeSlice(s, 0, 2)).toBe('a');
    expect(safeSlice(s, 0, 3)).toBe('a' + EMOJI);
    expect(safeSlice(s, 2)).toBe('b');
    expect(safeSlice(s, 1)).toBe(EMOJI + 'b');
    expect(safeSlice(s, -2)).toBe('b');
  });
  it('matches slice on plain text', () => {
    expect(safeSlice('hello', 1, 3)).toBe('hello'.slice(1, 3));
  });
  it('scrubs lone surrogates', () => {
    expect(LONE.test(toWellFormed('x\ud83dy'))).toBe(false);
    expect(toWellFormed('x\ud83dy')).toBe('x\ufffdy');
    expect(LONE.test(stringifyWellFormed({ a: ['\udc00'] }))).toBe(false);
  });
});

describe('collapsed history stays well-formed', () => {
  for (const pad of [0, 1]) {
    const text = 'a'.repeat(pad) + EMOJI.repeat(3000); // > verbatim cap; cuts at 300/2600/tail land mid-emoji for one parity
    const mk = (n: number): Message[] => {
      const msgs: Message[] = [];
      for (let i = 0; i < n; i++) {
        msgs.push(
          i % 2 === 0
            ? { role: 'user', content: text }
            : { role: 'assistant', content: 'ok ' + 'x'.repeat(3000) },
        );
      }
      return msgs;
    };

    it(`collapseHistory output has no lone surrogates (pad=${pad})`, async () => {
      const { messages } = await collapseHistory(mk(14), isCompressionProfitable, {
        keepTail: 0,
        minCollapsePrefix: 5,
        collapseChunk: 0,
      });
      const texts = JSON.stringify(
        messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'text'),
      );
      expect(texts).toContain('Most recent collapsed user turn');
      expect(LONE_ESCAPED.test(JSON.stringify(messages))).toBe(false);
    });

    it(`outgoing body is strict-JSON clean (pad=${pad})`, async () => {
      const raw = new TextEncoder().encode(
        JSON.stringify({ model: 'claude-3-5-sonnet', system: 'x'.repeat(80_000), messages: mk(30) }),
      );
      const { body } = await transformRequest(raw);
      const str = new TextDecoder().decode(body);
      expect(LONE.test(str)).toBe(false);
      expect(str).toContain('Most recent collapsed user turn');
      expect(LONE_ESCAPED.test(str)).toBe(false);
      JSON.parse(str);
    });
  }
});

describe('other fixed-offset caps stay well-formed', () => {
  for (const pad of [0, 1]) {
    const text = 'a'.repeat(pad) + EMOJI.repeat(400);
    it(`pin truncation (pad=${pad})`, () => {
      const pins = foldPins([{ role: 'user', content: `@pxpipe pin ${text}` }]);
      expect(pins[0]!.text).toContain('pin truncated');
      expect(LONE.test(pins[0]!.text)).toBe(false);
    });
    it(`live-request guard echo (pad=${pad})`, () => {
      const guard = buildLiveRequestGuard(text);
      expect(guard).toContain('…');
      expect(LONE.test(guard)).toBe(false);
    });
  }
});
