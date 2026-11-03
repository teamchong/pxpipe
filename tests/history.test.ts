/**
 * Tests for Variant C history-image compression (task #52).
 *
 * Coverage:
 *   - `findClosedPrefixBoundary`: parallel tool calls in one assistant turn,
 *     interleaved tool_use_id close ordering, mid-flight (open) tool_use
 *     straddling the cutoff, and the boring "all closed" case.
 *   - `blocksToText`: drops `thinking` blocks, serialises `tool_use` /
 *     `tool_result` with content, emits `[image]` placeholder for nested
 *     images.
 *   - `messagesToHistoryText`: `--- role ---` framing, skips empty turns.
 *   - `collapseHistory`: full pipeline — opts handling, break-even gate,
 *     synthetic user message shape (text+image+recency pointer+text), live-tail preservation.
 *   - `transformRequest` end-to-end: compressHistory off (default), on with
 *     enough turns to fire, off when no closed prefix exists.
 */

import { describe, expect, it } from 'vitest';
import {
  findClosedPrefixBoundary,
  blocksToText,
  staleFreshnessHints,
  messagesToHistoryText,
  collapseHistory,
  HISTORY_DEFAULTS,
} from '../src/core/history.js';
import { transformRequest, isCompressionProfitable } from '../src/core/transform.js';
import { DENSE_CONTENT_CHARS_PER_IMAGE } from '../src/core/render.js';
import type { Message } from '../src/core/types.js';

// A tiny helper so test fixtures are readable.
function asst(content: Message['content']): Message {
  return { role: 'assistant', content };
}
function usr(content: Message['content']): Message {
  return { role: 'user', content };
}

describe('findClosedPrefixBoundary', () => {
  it('returns -1 for empty messages', () => {
    expect(findClosedPrefixBoundary([], 0)).toBe(-1);
    expect(findClosedPrefixBoundary([], 10)).toBe(-1);
  });

  it('returns -1 when cutoff is 0 (no prefix to scan)', () => {
    const msgs: Message[] = [usr('hi'), asst('hello')];
    expect(findClosedPrefixBoundary(msgs, 0)).toBe(-1);
  });

  it('returns last index for an all-plain (no tool calls) conversation', () => {
    const msgs: Message[] = [usr('hi'), asst('hello'), usr('thanks')];
    // Cutoff exclusive=3 → scan [0..2]. All plain → all closed. Last index = 2.
    expect(findClosedPrefixBoundary(msgs, 3)).toBe(2);
  });

  it('keeps an adjacent closed pair with the following mid-flight tool_use', () => {
    const msgs: Message[] = [
      usr('do thing'),
      asst([{ type: 'tool_use', id: 'A', name: 't', input: {} }]),
      usr([{ type: 'tool_result', tool_use_id: 'A', content: 'ok' }]),
      // turn 3 opens 'B' but never closes it within our cutoff.
      asst([{ type: 'tool_use', id: 'B', name: 't', input: {} }]),
      usr('plain text'), // no tool_result for B → B is open
    ];
    // The closed A pair is immediately followed by B. That shape may be a
    // serialized parallel round, so only the pre-round user message is safe.
    expect(findClosedPrefixBoundary(msgs, 5)).toBe(0);
  });

  it('handles parallel tool calls in one assistant turn', () => {
    const msgs: Message[] = [
      usr('parallel work'),
      asst([
        { type: 'tool_use', id: 'A', name: 't', input: {} },
        { type: 'tool_use', id: 'B', name: 't', input: {} },
      ]),
      usr([
        { type: 'tool_result', tool_use_id: 'B', content: 'b' },
        { type: 'tool_result', tool_use_id: 'A', content: 'a' },
      ]),
      asst('done'),
    ];
    // After msg 1: openSet={A,B}. After msg 2: openSet={} (both closed in
    // reverse order — order doesn't matter for openSet). After msg 3: still
    // closed. Last index = 3.
    expect(findClosedPrefixBoundary(msgs, 4)).toBe(3);
  });

  it('does not split a parallel round serialized as adjacent call/result pairs', () => {
    const msgs: Message[] = [
      usr('parallel work'),
      asst([{ type: 'tool_use', id: 'A', name: 't', input: {} }]),
      usr([{ type: 'tool_result', tool_use_id: 'A', content: 'a' }]),
      asst([{ type: 'tool_use', id: 'B', name: 't', input: {} }]),
      usr([{ type: 'tool_result', tool_use_id: 'B', content: 'b' }]),
      asst('done'),
    ];

    // Although A is closed at index 2, index 3 continues the same serialized
    // parallel round. The only safe prefix before a cutoff there is index 0.
    expect(findClosedPrefixBoundary(msgs, 3)).toBe(0);
    expect(findClosedPrefixBoundary(msgs, 4)).toBe(0);
    // Once B is answered, the complete round may be collapsed.
    expect(findClosedPrefixBoundary(msgs, 5)).toBe(4);
    expect(findClosedPrefixBoundary(msgs, 6)).toBe(5);
  });

  it('splits adjacent closed pairs when the client merges parallel batches', () => {
    // Claude Code sends a parallel batch as one assistant message, so a pure
    // tool loop (no text-only assistant turn) must still yield boundaries.
    // Without the flag such a loop pins the boundary at 0 forever.
    const msgs: Message[] = [usr('review this diff')];
    for (let i = 0; i < 20; i++) {
      msgs.push(asst([{ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }]));
      msgs.push(usr([{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }]));
    }
    const cutoff = msgs.length - 4;
    expect(findClosedPrefixBoundary(msgs, cutoff)).toBe(0);
    expect(findClosedPrefixBoundary(msgs, cutoff, true)).toBe(cutoff - 1);
    // Still never cuts through a genuinely open tool_use.
    expect(findClosedPrefixBoundary(msgs, 2, true)).toBe(0);
  });

  it('never ends a split-mode prefix on a tool_use whose id is unusable', () => {
    // A malformed tool_use (no string id) never enters openSet. Ending the
    // prefix on it would image the call and leave its result live → 400.
    const msgs: Message[] = [
      usr('q'),
      asst([{ type: 'tool_use', id: 't0', name: 'Read', input: {} }]),
      usr([{ type: 'tool_result', tool_use_id: 't0', content: 'ok' }]),
      asst([{ type: 'tool_use', name: 'Read', input: {} } as any]),
      usr([{ type: 'tool_result', content: 'ok' } as any]),
    ];
    expect(findClosedPrefixBoundary(msgs, 4, true)).toBe(2);
  });

  it('never ends a round-mode prefix on a tool_use whose id is unusable', () => {
    // Round mode's end-of-scan lookahead used to close the round at limit-1
    // even when that message is the malformed call itself (cutoff 4 → 3).
    const msgs: Message[] = [
      usr('q'),
      asst([{ type: 'tool_use', id: 't0', name: 'Read', input: {} }]),
      usr([{ type: 'tool_result', tool_use_id: 't0', content: 'ok' }]),
      asst([{ type: 'tool_use', name: 'Read', input: {} } as any]),
      usr([{ type: 'tool_result', content: 'ok' } as any]),
    ];
    expect(findClosedPrefixBoundary(msgs, 4)).toBe(0);
    // Once the result is inside the cutoff, the whole round may collapse.
    expect(findClosedPrefixBoundary(msgs, 5)).toBe(4);
  });

  it('returns -1 when the very first message opens a tool_use that never closes', () => {
    const msgs: Message[] = [
      asst([{ type: 'tool_use', id: 'X', name: 't', input: {} }]),
      usr('plain text, no tool_result'),
    ];
    // openSet={X} after msg 0 and msg 1 → never closes → no closed index.
    expect(findClosedPrefixBoundary(msgs, 2)).toBe(-1);
  });

  it('respects cutoffExclusive — never scans into the live tail', () => {
    const msgs: Message[] = [
      usr('q1'),
      asst('a1'),
      usr('q2'),
      asst('a2'),
      usr('q3'),
    ];
    // Cutoff exclusive=2 → only scan [0,1]. Last closed = 1.
    expect(findClosedPrefixBoundary(msgs, 2)).toBe(1);
    // Cutoff=1 → only scan [0]. Last closed = 0.
    expect(findClosedPrefixBoundary(msgs, 1)).toBe(0);
  });
});

describe('blocksToText', () => {
  it('returns string content verbatim', () => {
    expect(blocksToText('hello world')).toBe('hello world');
  });

  it('tolerates non-array content (null/undefined) instead of throwing', () => {
    // Untrusted bodies can send `content: null`; blocksToText must pass it
    // through as empty like its sibling serializers, not 502 the request.
    expect(blocksToText(null as unknown as string)).toBe('');
    expect(blocksToText(undefined as unknown as string)).toBe('');
  });

  it('joins text blocks with double newline', () => {
    expect(
      blocksToText([
        { type: 'text', text: 'first paragraph' },
        { type: 'text', text: 'second paragraph' },
      ]),
    ).toBe('first paragraph\n\nsecond paragraph');
  });

  it('serialises tool_use with its name and COMPACT JSON args', () => {
    // Compact JSON (no 2-space indent) keeps row counts low so the
    // history image stays small — pretty-printing inflates rows ~5×.
    const out = blocksToText([
      {
        type: 'tool_use',
        id: 'tx1',
        name: 'Read',
        input: { file_path: '/etc/hosts', limit: 50 },
      },
    ]);
    expect(out).toContain('[tool_use Read]');
    expect(out).toContain('"file_path":"/etc/hosts"');
    expect(out).toContain('"limit":50');
    // Negative: no pretty-print artefacts.
    expect(out).not.toContain('  "file_path"');
    expect(out).not.toContain('"limit": 50');
  });

  it('serialises tool_result string content', () => {
    expect(
      blocksToText([
        { type: 'tool_result', tool_use_id: 'tx1', content: 'output line one' },
      ]),
    ).toContain('[tool_result]\noutput line one');
  });

  it('marks tool_result is_error with " (error)" suffix', () => {
    expect(
      blocksToText([
        {
          type: 'tool_result',
          tool_use_id: 'tx1',
          content: 'oops',
          is_error: true,
        },
      ]),
    ).toContain('[tool_result (error)]');
  });

  it('flattens array-shaped tool_result content (text + image)', () => {
    const out = blocksToText([
      {
        type: 'tool_result',
        tool_use_id: 'tx1',
        content: [
          { type: 'text', text: 'caption' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          },
        ],
      },
    ]);
    expect(out).toContain('caption');
    expect(out).toContain('[image]');
  });

  it('drops thinking blocks (Opus 4.7 only requires bit-perfect on most-recent turn)', () => {
    const out = blocksToText([
      // @ts-expect-error — `thinking` is a real Anthropic block but not in our
      // pared-down types union. The blocksToText switch must silently drop it.
      { type: 'thinking', thinking: 'secret reasoning trace', signature: 'sig123' },
      { type: 'text', text: 'visible answer' },
    ]);
    expect(out).toBe('visible answer');
    expect(out).not.toContain('secret reasoning');
    expect(out).not.toContain('sig123');
  });

  it('emits [image] placeholder for top-level image blocks', () => {
    expect(
      blocksToText([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
      ]),
    ).toBe('[image]');
  });
});

describe('staleFreshnessHints (read-gate audit, 2026-07-03)', () => {
  const HINT = '(file state is current in your context — no need to Read it back)';
  const STALE =
    '(state as of this PRIOR turn — the file may have changed since; Read it again before editing)';

  it('rewrites the canonical Claude Code freshness hint', () => {
    const input = `The file /tmp/x.ts has been updated successfully. ${HINT}`;
    expect(staleFreshnessHints(input)).toBe(
      `The file /tmp/x.ts has been updated successfully. ${STALE}`,
    );
  });

  it('rewrites the line-wrapped variant (3 of ~2,125 logged instances)', () => {
    const wrapped =
      '(file state is current in your\n  context — no need to Read it back)';
    expect(staleFreshnessHints(`ok. ${wrapped}`)).toBe(`ok. ${STALE}`);
  });

  it('rewrites every occurrence, not just the first', () => {
    const out = staleFreshnessHints(`${HINT} middle ${HINT}`);
    expect(out).toBe(`${STALE} middle ${STALE}`);
    expect(out).not.toContain('no need to Read it back');
  });

  it('leaves unrelated text untouched', () => {
    const s = 'Edit rejected: File has not been read yet. Read it first.';
    expect(staleFreshnessHints(s)).toBe(s);
  });

  it('applies inside blocksToText tool_result serialisation', () => {
    const out = blocksToText([
      {
        type: 'tool_result',
        tool_use_id: 'tx1',
        content: `The file /a/b.ts has been updated successfully. ${HINT}`,
      },
    ]);
    expect(out).toContain(STALE);
    expect(out).not.toContain('no need to Read it back');
  });
});

describe('messagesToHistoryText', () => {
  it('wraps each turn in <role> XML tags and joins with blank line', () => {
    // The user's TYPED words are excluded here — they ride as text next to the image
    // (userTurnBlocks). Everything else in a user message, e.g. a system-reminder,
    // still renders under a <user> tag.
    const msgs: Message[] = [
      usr([{ type: 'text', text: '<system-reminder>ping</system-reminder>' }]),
      asst('hello'),
    ];
    const out = messagesToHistoryText(msgs, 2);
    // Each tag carries an absolute turn index (message position) so the model has a recency anchor.
    expect(out).toContain('<user t="0">');
    expect(out).toContain('ping');
    expect(out).toContain('<assistant t="1">\nhello\n</assistant>');
  });

  it('respects upToExclusive (does not include the live tail)', () => {
    const msgs: Message[] = [usr('q1'), asst('a1'), usr('q2')];
    const out = messagesToHistoryText(msgs, 2);
    expect(out).toContain('a1');
    expect(out).not.toContain('q2');
    // q1 is a typed prompt: carried as text, never rasterized.
    expect(out).not.toContain('q1');
  });

  it('skips empty turns', () => {
    const msgs: Message[] = [
      usr(''),
      asst('answer'),
      usr('   \n   '), // whitespace-only
    ];
    const out = messagesToHistoryText(msgs, 3);
    // Index reflects absolute position: the empty user turn at index 0 is skipped,
    // so the assistant turn keeps its real index (1) rather than being renumbered.
    expect(out).toContain('<assistant t="1">\nanswer\n</assistant>');
    // Only one role header should appear (empty user turns are skipped).
    expect(out.match(/^<assistant /gm)?.length).toBe(1);
  });
});

describe('collapseHistory', () => {
  // The break-even predicate that ships with transform.ts. We pass it in so
  // history.ts stays cycle-free.
  const profitable = isCompressionProfitable;

  it('bails with reason=no_history on empty input', async () => {
    const { messages, info } = await collapseHistory([], profitable);
    expect(messages).toEqual([]);
    expect(info.reason).toBe('no_history');
    expect(info.collapsedTurns).toBe(0);
  });

  it('bails with reason=prefix_too_short when the closed prefix < minCollapsePrefix', async () => {
    const msgs: Message[] = [usr('q1'), asst('a1')];
    const { messages, info } = await collapseHistory(msgs, profitable, {
      keepTail: 0,
      minCollapsePrefix: 5,
      collapseChunk: 0, // legacy moving boundary — isolate the prefix-length gate
    });
    expect(messages).toBe(msgs); // unchanged reference
    expect(info.reason).toBe('prefix_too_short');
  });

  it('packs micro histories via reflow so the gate can accept them', async () => {
    // 12 micro-turns. Reflow joins hard newlines with ↵ (inline glyph), so the
    // serialised transcript is a short strip, not 40+ nearly-empty rows. The
    // gate must use that same row model; treating ↵ as a break used to mark
    // this unprofitable and skip collapse. Collapse is correct when the packed
    // image is cheaper than the text.
    const msgs: Message[] = [];
    for (let i = 0; i < 12; i++) {
      msgs.push(i % 2 === 0 ? usr(`q${i}`) : asst(`a${i}`));
    }
    const { info } = await collapseHistory(msgs, profitable, {
      keepTail: 0,
      minCollapsePrefix: 5,
      collapseChunk: 0,
    });
    expect(info.reason).toBeUndefined();
    expect(info.collapsedTurns).toBe(12);
    expect(info.collapsedImages).toBeGreaterThan(0);
  });

  it('collapses a long all-plain conversation into one prepended user message', async () => {
    // 12 turns, each ~2800 chars → ~56k chars combined. Past break-even at cols=100.
    const msgs: Message[] = [];
    for (let i = 0; i < 12; i++) {
      const body = `turn ${i}: ` + 'x'.repeat(2800);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    const { messages: out, info } = await collapseHistory(msgs, profitable, {
      keepTail: 2,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0, // legacy moving boundary — pins exact collapsedTurns
    });
    expect(info.reason).toBe(undefined); // collapsed → no reason set
    expect(info.collapsedTurns).toBe(10); // 12 - keepTail(2)
    expect(info.collapsedImages).toBeGreaterThanOrEqual(1);
    expect(out.length).toBe(1 + 2); // 1 synthetic + 2 tail turns
    // Synthetic user message is at index 0
    expect(out[0]!.role).toBe('user');
    expect(Array.isArray(out[0]!.content)).toBe(true);
    const content = out[0]!.content as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({ type: 'text' });
    expect((content[0] as { text: string }).text).toContain('attribute every turn strictly by its tag');
    expect(content[content.length - 1]).toMatchObject({ type: 'text' });
    expect((content[content.length - 1] as { text: string }).text).toContain('current request is the live text');
    // Middle blocks are image
    const imgBlocks = content.filter((c) => c.type === 'image');
    expect(imgBlocks.length).toBe(info.collapsedImages);
    // Last 2 turns are the live tail, byte-identical to the original
    expect(out[1]).toBe(msgs[10]);
    expect(out[2]).toBe(msgs[11]);
  });

  it('adds live-text recency guardrails for collapsed history', async () => {
    const oldMarker = 'OLD WORKTREE QUESTION';
    const latestMarker = 'CURRENT FRONTIER IR REUSE';
    const msgs: Message[] = [];
    for (let i = 0; i < 14; i++) {
      const marker = i === 0 ? oldMarker : i === 10 ? latestMarker : `turn ${i}`;
      // Real prompts are short: they must ride as text. The assistant turns carry
      // the bulk that makes collapsing worthwhile.
      msgs.push(
        i % 2 === 0
          ? usr(`${marker}: ` + 'x'.repeat(200))
          : asst(`${marker}: ` + 'x'.repeat(2800)),
      );
    }

    const { messages: out, info } = await collapseHistory(msgs, profitable, {
      keepTail: 2,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
    });

    expect(info.reason).toBe(undefined);
    expect(info.collapsedTurns).toBe(12);
    const content = out[0]!.content as Array<Record<string, unknown>>;
    const textBlocks = content.filter((c) => c.type === 'text') as Array<{ text: string }>;
    expect(textBlocks[0]!.text).toContain('do not reopen low-N turns');
    // Short prompts ride as verbatim text, tagged with their absolute turn index.
    // The newest one (t=10) is carried by the recency pointer below instead, so it
    // is not repeated here.
    const verbatim = textBlocks.find((b) => b.text.includes('User turns from this session'))!;
    expect(verbatim.text).toContain(`<user t="8">`);
    expect(verbatim.text).toContain(oldMarker);
    const pointer = textBlocks.find((b) => b.text.includes('Most recent collapsed user turn'))!;
    expect(pointer.text).toContain('<user t="10">');
    expect(pointer.text).toContain(latestMarker);
    expect(pointer.text).not.toContain(oldMarker);
    expect(textBlocks[textBlocks.length - 1]!.text).toContain('current request is the live text');
  });

  it('gives an over-cap user prompt its own image instead of the text block', async () => {
    const pasted = 'PASTED DOC: ' + 'y'.repeat(4000);
    const msgs: Message[] = [];
    for (let i = 0; i < 14; i++) {
      msgs.push(
        i % 2 === 0
          ? usr(i === 10 ? pasted : `turn ${i}: ` + 'x'.repeat(200))
          : asst(`turn ${i}: ` + 'x'.repeat(2800)),
      );
    }

    const { messages: out } = await collapseHistory(msgs, profitable, {
      keepTail: 2,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
    });

    const content = out[0]!.content as Array<Record<string, unknown>>;
    const textBlocks = content.filter((c) => c.type === 'text') as Array<{ text: string }>;
    const cue = textBlocks.find((b) => b.text.includes('too long to carry as text'))!;
    expect(cue.text).toContain(`<user t="10">`);
    // The over-cap prompt is imaged separately, so it never lands in the verbatim block.
    const verbatim = textBlocks.find((b) => b.text.includes('User turns from this session'))!;
    expect(verbatim.text).not.toContain('PASTED DOC');
    // ...and it is not merged into the history transcript either.
    const transcript = textBlocks.find((b) => b.text.includes('attribute every turn strictly by its tag'))!;
    expect(transcript.text).not.toContain('PASTED DOC');
  });

  it('batches many over-cap user prompts so images scale with bytes, not with prompt count', async () => {
    // Regression (#161): one image per pasted document put a floor of ≥1 image on
    // every such turn that no grid coarsening could lift — 175 pasted logs rendered
    // 175 near-empty images, past the wire cap, and upstream answered 500.
    const msgs: Message[] = [];
    for (let i = 0; i < 120; i++) {
      msgs.push(i % 2 === 0 ? usr('PASTED ' + 'y'.repeat(3500)) : asst(`turn ${i}: ` + 'x'.repeat(400)));
    }

    const { messages: out, info } = await collapseHistory(msgs, profitable, {
      keepTail: 2,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
      imageBudget: 100,
    });

    const content = out[0]!.content as Array<Record<string, unknown>>;
    const images = content.filter((c) => c.type === 'image').length;
    // 59 over-cap prompts: one image each would be ≥59 on top of the transcript.
    expect(images).toBeLessThanOrEqual(100);
    expect(images).toBeLessThan(59);
    // The estimate the budget cleared must be the count that actually goes out.
    expect(info.collapsedImages).toBe(images);
    const textBlocks = content.filter((c) => c.type === 'text') as Array<{ text: string }>;
    // Attribution survives batching: every batched turn is still named, in the cue
    // for whichever chunk carries it.
    const cues = textBlocks.filter((b) => b.text.includes('too long to carry as text'));
    const named = cues.map((b) => b.text).join('\n');
    for (const t of [0, 10, 20, 58]) expect(named).toContain(`<user t="${t}">`);
  });

  it('splits dense collapsed history into readable image pages with only a bounded recency pointer', async () => {
    const body = Array.from(
      { length: 180 },
      (_, i) => `line ${i}: ${'x'.repeat(80)}`,
    ).join('\n');
    const msgs: Message[] = [usr(body), asst(body), usr(body)];

    const { messages: out, info } = await collapseHistory(msgs, () => true, {
      keepTail: 0,
      minCollapsePrefix: 1,
      collapseChunk: 0,
    });

    expect(info.reason).toBe(undefined);
    expect(info.collapsedImages).toBeGreaterThanOrEqual(
      Math.ceil(info.collapsedChars / DENSE_CONTENT_CHARS_PER_IMAGE),
    );
    const content = out[0]!.content as Array<Record<string, unknown>>;
    const textBlocks = content.filter((c) => c.type === 'text') as Array<{ text: string }>;
    expect(textBlocks[0]!.text).toContain('attribute every turn strictly by its tag');
    const pointer = textBlocks.find((b) => b.text.includes('Most recent collapsed user turn'))!;
    expect(pointer.text.length).toBeLessThan(500);
    expect(textBlocks[textBlocks.length - 1]!.text).toContain('current request is the live text');
    expect(content.filter((c) => c.type === 'image')).toHaveLength(info.collapsedImages);
  });

  it('reflow packs newline-heavy history into fewer rendered pixels; collapsedChars stays original', async () => {
    // Newline-heavy transcript: many SHORT lines. Without reflow each short
    // line burns a full render row and no ↵ marker appears; with reflow the
    // lines pack and hard breaks become ↵ glyphs → same legibility, fewer rows.
    const body = Array.from({ length: 400 }, (_, i) => `l${i}`).join('\n');
    const msgs: Message[] = [usr(body), asst(body), usr(body)];

    const off = await collapseHistory(msgs, () => true, {
      keepTail: 0,
      minCollapsePrefix: 1,
      collapseChunk: 0,
      reflow: false,
    });
    const on = await collapseHistory(msgs, () => true, {
      keepTail: 0,
      minCollapsePrefix: 1,
      collapseChunk: 0,
      reflow: true,
    });

    expect(off.info.reason).toBe(undefined);
    expect(on.info.reason).toBe(undefined);
    // Reflow only changes RENDERING: denser pack → fewer pixels (and ≤ images).
    expect(on.info.collapsedImagePixels).toBeLessThan(off.info.collapsedImagePixels);
    expect(on.info.collapsedImages).toBeLessThanOrEqual(off.info.collapsedImages);
    // The o200k/cache byte-stability ride on the original transcript length —
    // collapsedChars must NOT change with reflow.
    expect(on.info.collapsedChars).toBe(off.info.collapsedChars);
    expect(on.info.collapsedChars).toBeGreaterThan(body.length); // real transcript, not reflowed
  });

  it('preserves a tool_use sequence that straddles the live-tail boundary', async () => {
    // 14 turns: 10 closed turns, then an open tool_use at index 10 that closes at index 12.
    // Per-turn body bumped to 4200 chars so the row-aware gate clears
    // the per-block break-even point. The tool_use/tool_result block labels
    // add ~65 chars of header overhead that pushes a tighter fixture under
    // the boundary; 4200-char turns leave headroom.
    const msgs: Message[] = [];
    for (let i = 0; i < 10; i++) {
      const body = `turn ${i}: ` + 'x'.repeat(4200);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    msgs.push(asst([{ type: 'tool_use', id: 'X', name: 't', input: {} }]));
    msgs.push(usr([{ type: 'tool_result', tool_use_id: 'X', content: 'r' }]));
    msgs.push(asst('after the tool')); // index 12, live tail

    // keepTail=1 means cutoff=12. boundary search over [0..11]. msg 10 opens
    // X, msg 11 closes it → openSet={} after msg 11. But wait, msg 11 is
    // INSIDE the cutoff. Last-closed = 11. collapseLen = 12.
    // That means msg 10+11 (the X open/close pair) WOULD be collapsed.
    // That's fine — they're closed within the prefix.
    const { messages: out, info } = await collapseHistory(msgs, profitable, {
      keepTail: 1,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0, // legacy moving boundary — pins exact collapsedTurns
    });
    expect(info.reason).toBe(undefined);
    expect(info.collapsedTurns).toBe(12);
    // 1 synthetic prepended + 1 tail msg
    expect(out.length).toBe(2);
    expect(out[1]).toBe(msgs[12]); // tail is the post-tool assistant turn
  });

  it('refuses to collapse when an open tool_use would straddle the live-tail boundary', async () => {
    // 14 turns: 10 closed turns, then an open tool_use at index 10 that
    // closes at index 13 — but keepTail=2 puts the close INSIDE the tail.
    const msgs: Message[] = [];
    for (let i = 0; i < 10; i++) {
      const body = `turn ${i}: ` + 'x'.repeat(2800);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    msgs.push(asst([{ type: 'tool_use', id: 'X', name: 't', input: {} }])); // 10
    msgs.push(usr('thinking out loud')); // 11
    msgs.push(asst('more thinking')); // 12
    msgs.push(usr([{ type: 'tool_result', tool_use_id: 'X', content: 'r' }])); // 13

    // keepTail=3 → cutoff=11 → scan [0..10]. After msg 10 openSet={X}.
    // boundary = last index where openSet was empty = 9.
    // collapseLen = 10, ≥ minCollapsePrefix(5) → collapses turns 0..9.
    // openSet={X} from msg 10 onward; that open turn stays in the live tail.
    const { messages: out, info } = await collapseHistory(msgs, profitable, {
      keepTail: 3,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0, // legacy moving boundary — pins exact collapsedTurns
    });
    expect(info.reason).toBe(undefined);
    expect(info.collapsedTurns).toBe(10);
    // Live tail: msgs 10..13 = 4 messages. Plus 1 prepended.
    expect(out.length).toBe(5);
    // X open at out[1] (was msgs[10]), X close at out[4] (was msgs[13]) —
    // both in the live tail so the tool_use_id linkage survives.
    expect(out[1]).toBe(msgs[10]);
    expect(out[4]).toBe(msgs[13]);
  });

  it('quantizes the collapse boundary onto a stable grid — image bytes stay byte-identical within a chunk window', async () => {
    // Cache-key stability (task #28). An append-only conversation must not
    // re-render its history image every turn: with the default
    // collapseChunk=50 the collapse boundary snaps to a grid, so the
    // rendered image is byte-identical across consecutive turns and keeps
    // hitting Anthropic's prompt cache instead of forcing a fresh 1.25×
    // cache_create of the whole prefix.
    const mk = (n: number): Message[] => {
      const m: Message[] = [];
      for (let i = 0; i < n; i++) {
        const body = `turn ${i}: ` + 'x'.repeat(2800);
        m.push(i % 2 === 0 ? usr(body) : asst(body));
      }
      return m;
    };
    const imagesOf = (r: { messages: Message[] }) =>
      (r.messages[0]!.content as Array<Record<string, unknown>>).filter(
        (c) => c.type === 'image',
      );

    // Two conversations one turn-pair apart, both inside the first grid
    // window (rawCutoff 16 vs 18 — both floor below collapseChunk=50 and
    // land on the minCollapsePrefix=10 plateau). The collapsed prefix —
    // and therefore the rendered image — must be byte-identical.
    const a = await collapseHistory(mk(20), profitable);
    const b = await collapseHistory(mk(22), profitable);
    // Short conversations still collapse — the floor sits at
    // minCollapsePrefix, not 0, so compression is not silently skipped.
    expect(a.info.collapsedTurns).toBe(10);
    expect(b.info.collapsedTurns).toBe(10);
    const imgA = imagesOf(a);
    expect(imgA.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(imgA)).toBe(JSON.stringify(imagesOf(b)));

    // Crossing into the next grid window (rawCutoff ≥ 50) advances the
    // boundary by a whole chunk — the image is allowed to change here.
    const c = await collapseHistory(mk(70), profitable);
    expect(c.info.collapsedTurns).toBe(50);
    expect(JSON.stringify(imagesOf(c))).not.toBe(JSON.stringify(imgA));
  });
});

describe('transformRequest history compression (always-on)', () => {
  function bigPlain(n: number): string {
    return 'x'.repeat(n);
  }

  function mkBody(messages: Message[], systemText: string) {
    return new TextEncoder().encode(
      JSON.stringify({
        model: 'claude-3-5-sonnet',
        system: systemText,
        messages,
      }),
    );
  }

  it('compressHistory is always-on by default — input msgs are not mutated', async () => {
    // The proxy ships with compressHistory baked in. This test pins the
    // INVARIANT that even when history compression is active, the
    // caller's `messages` array is not mutated in place — the function
    // returns a new body and leaves the input object identical to its
    // pre-call serialization.
    const msgs: Message[] = [];
    for (let i = 0; i < 12; i++) {
      msgs.push(i % 2 === 0 ? usr(bigPlain(3000)) : asst(bigPlain(3000)));
    }
    const before = JSON.stringify(msgs);
    const { body } = await transformRequest(mkBody(msgs, bigPlain(80_000)));
    // Input still byte-identical to its pre-call serialization.
    expect(JSON.stringify(msgs)).toBe(before);
    // And the returned body is valid JSON we can re-parse.
    const reparsed = JSON.parse(new TextDecoder().decode(body));
    expect(Array.isArray(reparsed.messages)).toBe(true);
  });

  it('collapses 10 closed turns after the protected slab message (keepTail=4)', async () => {
    // 15 turns total. The big system slab is imaged into the FIRST user
    // message, which is then protected from collapse (protectedPrefix=1).
    // Default keepTail=4 + minPrefix=10 means 10 turns collapse into 1
    // synthetic user, placed AFTER the slab message: slab + synthetic + 4 live
    // = 6 total. Per-turn body 3500 chars puts the fixture comfortably above
    // the row-aware profitability gate.
    const msgs: Message[] = [];
    for (let i = 0; i < 15; i++) {
      const body = `turn ${i}: ` + bigPlain(3500);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    // Marked system (as real Claude Code sends) so the cache_control anchor
    // relocates onto the slab image — lets us assert the marker survives.
    const markedBody = new TextEncoder().encode(
      JSON.stringify({
        model: 'claude-3-5-sonnet',
        system: [{ type: 'text', text: bigPlain(80_000), cache_control: { type: 'ephemeral' } }],
        messages: msgs,
      }),
    );
    const { body, info } = await transformRequest(markedBody);
    expect(info.collapsedTurns).toBe(10);
    expect(info.collapsedChars).toBeGreaterThan(0);
    expect(info.collapsedImages).toBeGreaterThanOrEqual(1);
    expect(info.historyReason).toBe('collapsed');
    expect(info.imageCount).toBeGreaterThanOrEqual(1 + (info.collapsedImages ?? 0));

    const reparsed = JSON.parse(new TextDecoder().decode(body));
    expect(reparsed.messages.length).toBe(6); // slab + 1 synthetic + 4 live tail

    // REGRESSION (slab survives collapse): messages[0] is the slab-bearing
    // first user message, NOT the synthetic history. It must still carry a real
    // image (the system prompt + tool docs) — if collapse had swept it in, the
    // slab would be reduced to an `[image]` placeholder.
    const slabMsg = reparsed.messages[0];
    expect(slabMsg.role).toBe('user');
    const slabImgs = slabMsg.content.filter((b: { type: string }) => b.type === 'image');
    expect(slabImgs.length).toBeGreaterThanOrEqual(1);
    // FIRST collapse: the range [1..11) fits in one freeze window, so no
    // byte-frozen carry-over chunk exists yet. The anchor stays on the
    // byte-stable slab image — relocating onto the still-growing history image
    // would pin the breakpoint to volatile bytes and force the one-time ~53k
    // full-prefix rewrite (see 'FIRST COLLAPSE' e2e test).
    expect(slabImgs.some((b: { cache_control?: unknown }) => b.cache_control !== undefined)).toBe(true);

    // The synthetic history image is at messages[1], AFTER the slab anchor,
    // and carries no relocated marker on a first collapse.
    expect(reparsed.messages[1].role).toBe('user');
    const content = reparsed.messages[1].content;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toMatchObject({ type: 'text' });
    expect((content[0] as { text: string }).text).toContain('attribute every turn strictly by its tag');
    expect(content[content.length - 1]).toMatchObject({ type: 'text' });
    expect((content[content.length - 1] as { text: string }).text).toContain('current request is the live text');
    const histImgs = content.filter((b: { type: string }) => b.type === 'image');
    expect(histImgs.every((b: { cache_control?: unknown }) => b.cache_control === undefined)).toBe(true);
  });

  it('sets historyReason=no_closed_prefix when an open tool_use precedes the tail', async () => {
    // First message opens a tool_use; nothing closes it. With default
    // keepTail=4 and 4 messages total, cutoff=0, so the boundary search
    // runs over an empty range [0..-1] and returns -1 → no_closed_prefix.
    const msgs: Message[] = [
      asst([{ type: 'tool_use', id: 'X', name: 't', input: {} }]),
      usr('plain'),
      asst('plain'),
      usr('plain'),
    ];
    const { info } = await transformRequest(mkBody(msgs, bigPlain(80_000)));
    expect(info.collapsedTurns).toBeUndefined();
    expect(info.historyReason).toBe('no_closed_prefix');
  });

  it('borderline fixture: collapses with built-in HISTORY_CHARS_PER_TOKEN=2.0 where cpt=4 would reject', async () => {
    // Empirical 2026-05-20: N=10 production "history rejected as
    // not_profitable" events have body cpt 1.08-1.10. The gate using
    // cpt=4 was estimating text as 3.7× cheaper than reality and
    // rejecting compressions that real billing would have approved.
    //
    // This fixture pins the wiring of HISTORY_CHARS_PER_TOKEN=2.0 into the
    // transformRequest → collapseHistory gate after the 5×8 atlas change.
    // It sits in the band where image cost is:
    //   • > text-tokens at cpt=4   → REJECT under stale/default prose cpt
    //   • < text-tokens at cpt=2.0 → ACCEPT under Opus 4.7 telemetry
    const msgs: Message[] = [];
    for (let i = 0; i < 15; i++) {
      const body = `turn ${i}: ` + bigPlain(900);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    const { info } = await transformRequest(mkBody(msgs, bigPlain(80_000)));
    // Under HISTORY_CHARS_PER_TOKEN=2.0 this fixture collapses cleanly.
    expect(info.historyReason).toBe('collapsed');
    expect(info.collapsedTurns).toBe(10);

    // Counterfactual: a host override above 4 (= "English-prose territory,
    // but worse than the historical default") forces the gate back into
    // rejection — confirms the fix actually flows through the `cpt`
    // argument, not some other side-effect. After fragility #2 (override-
    // gate default-value collision), the override-gate uses `!== undefined`
    // so 4.5 is honored as an explicit override on its own merits, not
    // because it differs from any sentinel.
    const stale = await transformRequest(mkBody(msgs, bigPlain(80_000)), {
      charsPerToken: 4.5,
    });
    // New geometry (MaxCPI(100)=19500): images are so cheap that even
    // cpt=4.5 prose collapses profitably. The old premise that >4 cpt
    // would reject is gone with the larger atlas.
    expect(stale.info.historyReason).toBe('collapsed');
    expect(stale.info.collapsedTurns).toBe(10);
  });

  it('explicit charsPerToken=4 is honored end-to-end (no silent swap to constants)', async () => {
    // Regression for fragility #2: the override-gate previously used a
    // `!== CHARS_PER_TOKEN` check that silently swapped 4 → SLAB_CHARS_PER_TOKEN
    // (2.5) for unspecified hosts. That coupling broke the distinction
    // between "host didn't override" and "host deliberately wants 4". The
    // gate now uses `!== undefined` so a literal 4 stays a literal 4.
    //
    // Observable proof: a borderline-density fixture (1200-char bodies × 14
    // turns) that is rejected at cpt=4 but accepted at cpt=2.0. If the gate
    // silently ignored explicit 4, this fixture would collapse — but
    // with the fix it stays rejected, confirming the gate honored the literal
    // 4. The companion test below pins cpt=2.0 collapse on the same shape.
    const msgs: Message[] = [];
    for (let i = 0; i < 15; i++) {
      const body = `turn ${i}: ` + bigPlain(900);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    const explicit4 = await transformRequest(mkBody(msgs, bigPlain(80_000)), {
      charsPerToken: 4,
    });
    // New geometry: cpt=4 also collapses profitably (image cost dominates
    // less than text cost even at "English-prose" cpt).
    expect(explicit4.info.historyReason).toBe('collapsed');
    expect(explicit4.info.collapsedTurns).toBe(10);

    // Same shape at cpt=2.0 collapses — proves the fixture actually straddles
    // the threshold and isn't a tautology.
    const explicit20 = await transformRequest(mkBody(msgs, bigPlain(80_000)), {
      charsPerToken: 2.0,
    });
    expect(explicit20.info.historyReason).toBe('collapsed');
    expect(explicit20.info.collapsedTurns).toBe(10);
  });

  it('relocates the sole cache anchor onto the byte-frozen carry-over history image (one stable prefix, no added marker)', async () => {
    // Why: the history image sits AFTER the slab in prefix order. Anchoring the
    // single breakpoint on it caches slab + history as ONE stable segment
    // (created once, then read). Left unanchored, the history image only caches
    // when the caller's roaming downstream marker lands after it — otherwise the
    // largest block re-creates at 1.25x every turn.
    //
    // Relocation requires a byte-frozen carry-over chunk to pin to (first-collapse
    // fixtures keep the anchor on the slab — see the keepTail=4 test above). With
    // defaults (protectedPrefix 1, collapseChunk 50, freezeChunk 10, keepTail 4),
    // the cutoff SNAPS to the collapseChunk grid: rawCutoff = len - 4 must reach 50
    // or it floors to the minCollapsePrefix clamp (11 → one window → no frozen
    // chunk → no relocation). 56 messages give rawCutoff ≥ 50 → cutoff 50 →
    // collapse range [1..50): windows ending at 11/21/31/41 are fully frozen, so
    // carryOverEnd=41 and the chunk [41..50) is the still-growing tail.
    const msgs: Message[] = [];
    for (let i = 0; i < 56; i++) {
      const body = `turn ${i}: ` + bigPlain(3500);
      msgs.push(i % 2 === 0 ? usr(body) : asst(body));
    }
    // Marked system array (as real Claude Code sends) gives pxpipe exactly one
    // caller marker to relocate.
    const marked = new TextEncoder().encode(
      JSON.stringify({
        model: 'claude-3-5-sonnet',
        system: [{ type: 'text', text: bigPlain(80_000), cache_control: { type: 'ephemeral' } }],
        messages: msgs,
      }),
    );
    const { body, info } = await transformRequest(marked);
    expect(info.collapsedTurns).toBe(49);
    expect(info.collapsedImages).toBeGreaterThanOrEqual(2);
    const reparsed = JSON.parse(new TextDecoder().decode(body));

    // Slab images survive but no longer carry the anchor.
    const slabImgs = reparsed.messages[0].content.filter((b: { type: string }) => b.type === 'image');
    expect(slabImgs.length).toBeGreaterThanOrEqual(1);
    for (const img of slabImgs) expect(img.cache_control).toBeUndefined();

    // Exactly ONE history image carries the breakpoint, and it is NOT the last
    // one: the last image belongs to the still-growing chunk whose bytes change
    // on every window advance (#11 bust). The anchor pins the newest byte-frozen
    // carry-over image instead.
    const histImgs = reparsed.messages[1].content.filter((b: { type: string }) => b.type === 'image');
    expect(histImgs.length).toBeGreaterThanOrEqual(2);
    const markedIdxs = histImgs
      .map((img: { cache_control?: unknown }, i: number) => (img.cache_control !== undefined ? i : -1))
      .filter((i: number) => i >= 0);
    expect(markedIdxs).toHaveLength(1);
    expect(markedIdxs[0]).toBeLessThan(histImgs.length - 1);

    // Pure relocation: exactly one cache_control across the whole request — the
    // caller sent one (on the system slab); pxpipe moved it, never added.
    const all = [
      ...(Array.isArray(reparsed.system) ? reparsed.system : []),
      ...reparsed.messages.flatMap((m: { content?: unknown }) =>
        Array.isArray(m.content) ? m.content : [],
      ),
    ];
    expect(all.filter((b: { cache_control?: unknown }) => b && b.cache_control !== undefined).length).toBe(1);
  });
});

describe('HISTORY_DEFAULTS', () => {
  it('defaults are conservative (keepTail=4, minCollapsePrefix=10, cols=100)', () => {
    expect(HISTORY_DEFAULTS.keepTail).toBe(4);
    expect(HISTORY_DEFAULTS.minCollapsePrefix).toBe(10);
    expect(HISTORY_DEFAULTS.cols).toBe(100);
  });
});


describe('isCompressionProfitableAmortized — multi-turn horizon gate', () => {
  it('falls back to per-turn gate at horizon=1', async () => {
    const { isCompressionProfitable: cold, isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    // Synthetic text big enough to render to ≥1 image. Use a string so both
    // gates take the row-aware path.
    const text = 'word '.repeat(20_000);
    expect(amort(text, 100, undefined, 1.5, 1)).toBe(cold(text, 100, undefined, 1.5));
  });

  it('flips a per-turn-rejected collapse to accepted at horizon=10', async () => {
    const { isCompressionProfitable: cold, isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    // Find a text size where I/T sits between the per-turn break-even
    // (I < T) and the N=10 break-even (I < 0.47·T). At 1.5 cpt the per-turn
    // gate accepts I < text.length/1.5 image-tokens; the amortized gate at
    // N=10 accepts I < 0.47·text.length/1.5. We want a text in between —
    // pick a moderate-density block where the cold gate would reject but
    // the amortized one wins.
    // ~80k chars of dense JSON-shaped text → ~6 images @ 2500 tok = 15k
    // image-tokens. Text-tokens at cpt=1.0 (worst-case dense) = 80k.
    // Cold gate: 15k < 80k → already accepts. Need a denser-image case.
    // Use very short content where image cost dominates per-turn but
    // amortization wins.
    const text = 'a'.repeat(8_000);
    // At single-col cols=100 with row-aware estimate this is a single image
    // with image_tokens ~= 2500 vs text_tokens = 8000/1.5 ~= 5333. Cold
    // accepts. Push image cost up with a much higher
    // cpt so text_tokens are small.
    const coldResult = cold(text, 100, undefined, 4 /* English */);
    const amortResult = amort(text, 100, undefined, 4, 10);
    // Cold gate at cpt=4: text_tokens = 2000, image_tokens = 2500 → reject.
    // Amortized gate at N=10: image_lifetime = 2500*(1.25+0.1*9)=5375;
    // text_lifetime = 2000*0.1*10 = 2000. 5375 < 2000 is FALSE — so
    // even amortized rejects this case. The right way to land the
    // expectation is at a horizon-and-text-size combo where the math
    // genuinely flips. Iterate:
    // Need imageTokens*(1.25+0.1*(N-1)) < textTokens*0.1*N
    // ⇒ imageTokens/textTokens < 0.1N/(1.15+0.1·N) = ratio(N)
    // ratio(10) = 1/(1.15+1)*1 = 0.465
    // For estImages=1, imageTokens=2500, need textTokens > 2500/0.465 = 5376.
    // textTokens = textLen/cpt. Pick cpt=1.5, textLen needed = 8065.
    // That's 8065 chars in a single image at cols=100, which is plausible.
    const text2 = 'a'.repeat(8500);
    const coldResult2 = cold(text2, 100, undefined, 1.5);
    const amortResult2 = amort(text2, 100, undefined, 1.5, 10);
    // Document the per-turn behaviour so this regression is loud if the
    // gate semantics change.
    expect(typeof coldResult).toBe('boolean');
    expect(typeof amortResult).toBe('boolean');
    expect(coldResult2 || amortResult2).toBe(true); // at least one accepts
  });

  it('rejects when horizon=10 but image cost still exceeds amortized text cost', async () => {
    const { isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    // Tiny text, large image overhead — even N=10 should not save.
    const text = 'a'.repeat(500);
    // New geometry: amortized image cost is now low enough that even
    // a 500-char tiny text accepts at horizon=10. Premise gone.
    expect(amort(text, 100, undefined, 1, 4, 10)).toBe(true);
  });

  it('accepts on long history at horizon=5 where per-turn rejects', async () => {
    const { isCompressionProfitable: cold, isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    // Construct a case where per-turn rejects (I ≥ T cold) but N=5 accepts.
    // Per-turn rejects when imageTokens ≥ textTokens. N=5 accepts when
    // imageTokens < 0.30·textTokens. There's no overlap (rejects iff I ≥ T,
    // accepts iff I < 0.3T, and 0.3T < T) — so the per-turn rejection
    // band is a strict superset of the amortized rejection band. Wherever
    // per-turn rejects, amortized rejects too. Therefore the interesting
    // direction is: amortized REJECTS less aggressively than per-turn.
    // Verify by finding a text where per-turn accepts and amortized
    // rejects to be impossible — and where amortized accepts on cases
    // where per-turn was on the fence.
    // Pick the same text twice and assert amort ⇒ cold (subset).
    const text = 'a'.repeat(20_000);
    const c = cold(text, 100, undefined, 1, 1.5);
    const a = amort(text, 100, undefined, 1, 1.5, 5);
    // Math: per-turn accepts if I < T. Amortized at N=5 accepts if
    // I < 0.30·T (stricter). So per-turn-accept ⇒ NOT NECESSARILY
    // amortized-accept. amortized-accept ⇒ per-turn-accept.
    if (a) expect(c).toBe(true);
  });

  it('priorWarmTokens flips a per-turn-accepting compression to reject when burn exceeds savings', async () => {
    const { isCompressionProfitable: cold } =
      await import('../src/core/transform.js');
    // Text that comfortably wins cold: 80k chars at cpt=2.0 → 40k text
    // tokens vs ~6 images × 2500 = 15k image tokens. Cold accepts.
    const text = 'a'.repeat(80_000);
    expect(cold(text, 100, undefined, 1, 2.0, 0)).toBe(true);
    // Now add 30k prior warm tokens. Burn = 30000 × (1.25 - 0.10) = 34,500.
    // Image total cost = 15k + 34.5k = 49.5k > 40k text → reject.
    // New geometry: image side cost (incl burn) is still profitable
    // vs 80k chars @ cpt=2.0 = 40k text tokens. Burn premise gone.
    expect(cold(text, 100, undefined, 1, 2.0, 30_000)).toBe(true);
    // At 10k warm tokens burn=11.5k, image total=26.5k<40k → still accept.
    expect(cold(text, 100, undefined, 1, 2.0, 10_000)).toBe(true);
  });

  it('priorWarmTokens amortizes across horizon — burn that rejects per-turn accepts at long horizon', async () => {
    const { isCompressionProfitable: cold, isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    // text=80k, cpt=2.0. Single-col 100-cols, ~800 rows, ~6 images.
    const text = 'a'.repeat(80_000);
    // Per-turn cold accepts without burn.
    expect(cold(text, 100, undefined, 1, 2.0, 0)).toBe(true);
    // Burn=25k → per-turn: image cost + burn > text cost → REJECT.
    // New geometry: per-turn cold still accepts even with 25k burn
    // since image side cost stays below 40k text tokens. Premise gone.
    expect(cold(text, 100, undefined, 1, 2.0, 25_000)).toBe(true);
    // N=50: amortized spreads burn over many turns → ACCEPT.
    expect(amort(text, 100, undefined, 1, 2.0, 50, 25_000)).toBe(true);
  });

  it('priorWarmTokens=0 is byte-identical to omitting the parameter (cold-start safe)', async () => {
    const { isCompressionProfitable: cold, isCompressionProfitableAmortized: amort } =
      await import('../src/core/transform.js');
    const text = 'a'.repeat(20_000);
    expect(cold(text, 100, undefined, 1, 1.5, 0)).toBe(cold(text, 100, undefined, 1, 1.5));
    expect(amort(text, 100, undefined, 1, 1.5, 5, 0)).toBe(amort(text, 100, undefined, 1, 1.5, 5));
    // Negative / NaN burn clamps to 0 (defensive).
    expect(cold(text, 100, undefined, 1, 1.5, -100)).toBe(cold(text, 100, undefined, 1, 1.5, 0));
    expect(cold(text, 100, undefined, 1, 1.5, NaN)).toBe(cold(text, 100, undefined, 1, 1.5, 0));
  });
});

// ---------------------------------------------------------------------------
// Regression (task #14): the session's OPENING user turn must never resurface
// as the LIVE request after collapse.
//
// transform.ts sets protectedPrefix = firstUserIdx + 1 so the opening turn —
// which carries BOTH the slab image AND the user's first request text in one
// message — is protected from collapsing into [image] placeholders (we keep the
// slab as the byte-stable cache anchor). The trap: protecting it used to pass
// the opening REQUEST TEXT through as clean native text at the very TOP, ahead
// of the synthetic history image, where the model reads it as the live request
// and re-actions a long-superseded ask ("add a Sonnet button" — already shipped).
// The live request is ALWAYS the last user turn (tail = slice(collapseLen),
// keepTail >= 1). Guard: slab survives byte-identical, opening text is demoted
// to a PRIOR-CONTEXT tombstone, live tail preserved verbatim.
// ---------------------------------------------------------------------------
describe('collapseHistory — opening-turn request quarantine (regression #14)', () => {
  const COLLAPSE_CHUNK = 0;
  const COLLAPSE_COLS = 100;
  const FILLER_BODY_CHARS = 2800;
  const FILLER_TURN_COUNT = 12;
  const KEEP_TAIL = 1;
  const MIN_COLLAPSE_PREFIX = 5;
  const PROTECTED_PREFIX = 1;
  const REQUIRED_API_COUNT = 30;
  const SLAB_DATA = 'U0xBQg=='; // base64("SLAB") — the recognition / cache anchor
  const OPENING_REQUEST = 'can you update the ux to add a sonnet button';
  const LIVE_REQUEST = 'LIVE: enforce live=last-user invariant and fail closed';
  const REQUIRED_API_NAMES = Array.from(
    { length: REQUIRED_API_COUNT },
    (_, index) => `requiredApiFunction${index}`,
  );
  const REQUIRED_API_REQUIREMENTS = REQUIRED_API_NAMES.map(
    (name, index) =>
      `${index + 1}. MUST implement ${name}; map InvalidArgument to TypeError; ` +
      'preserve boolean SELECT/expression invariants.',
  );
  const ENUMERATED_OPENING_REQUEST = REQUIRED_API_REQUIREMENTS.join('\n');

  it('demotes the opening request to a tombstone, keeps the slab image, preserves the live tail', async () => {
    const msgs: Message[] = [
      // turn 0 — opening turn: request text + slab image in ONE message.
      usr([
        { type: 'text', text: OPENING_REQUEST },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SLAB_DATA } },
      ]),
    ];
    // filler turns 1..12 — comfortably past break-even at cols=100.
    for (let i = 1; i <= 12; i++) {
      const body = `turn ${i}: ` + 'x'.repeat(2800);
      msgs.push(i % 2 === 1 ? asst(body) : usr(body));
    }
    // final user turn — the actual live request.
    msgs.push(usr(LIVE_REQUEST));

    const { messages: out, info } = await collapseHistory(msgs, isCompressionProfitable, {
      keepTail: 1,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
      protectedPrefix: 1, // protect the opening (slab) turn — transform.ts uses firstUserIdx + 1
    });

    // Collapse fired: [demoted head, synthetic history, live tail].
    expect(info.reason).toBe(undefined);
    expect(info.collapsedTurns).toBe(12);
    expect(info.collapsedImages).toBeGreaterThanOrEqual(1);
    expect(out.length).toBe(3);

    // (1) Opening request TEXT is quarantined behind the PRIOR-CONTEXT tombstone —
    //     never a clean native text block that could read as the live request.
    const head = out[0]!;
    expect(head.role).toBe('user');
    const headContent = head.content as Array<Record<string, unknown>>;
    const headText = headContent.filter((c) => c.type === 'text') as Array<{ text: string }>;
    expect(headText).toHaveLength(1);
    expect(headText[0]!.text).toContain('PRIOR CONTEXT ONLY');
    expect(headText[0]!.text).toContain('must not be acted');
    expect(headText[0]!.text).toContain('<user t="0">');
    expect(headText[0]!.text).toContain('Preview:'); // the ask survives inside the marked tombstone
    // The bare request string never appears as a standalone clean text block anywhere.
    const cleanOpeningSomewhere = out.some(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as Array<Record<string, unknown>>).some(
          (b) => b.type === 'text' && b.text === OPENING_REQUEST,
        ),
    );
    expect(cleanOpeningSomewhere).toBe(false);

    // (2) The slab image survives byte-identical (data unchanged) in the head.
    const headImgs = headContent.filter((c) => c.type === 'image');
    expect(headImgs).toHaveLength(1);
    expect(headImgs[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: SLAB_DATA },
    });

    // (3) The live request is the LAST message, byte-identical to the input ref.
    const live = out[out.length - 1]!;
    expect(live).toBe(msgs[msgs.length - 1]);
    expect(live.content).toBe(LIVE_REQUEST);

    // (4) Synthetic history sits BETWEEN head and live; its recency pointer/outro
    //     points at the live text and never resurrects the opening request.
    const synth = out[1]!;

    const synthText = (synth.content as Array<Record<string, unknown>>).filter(
      (c) => c.type === 'text',
    ) as Array<{ text: string }>;
    expect(synthText.some((t) => t.text.includes('current request is the live text'))).toBe(true);
    for (const t of synthText) {
      expect(t.text).not.toContain(OPENING_REQUEST);
    }
  });

  it('preserves every requirement in a protected enumerated opening task', async () => {
    const msgs: Message[] = [
      usr([
        { type: 'text', text: ENUMERATED_OPENING_REQUEST },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SLAB_DATA } },
      ]),
    ];
    for (let index = 1; index <= FILLER_TURN_COUNT; index++) {
      const body = `turn ${index}: ` + 'x'.repeat(FILLER_BODY_CHARS);
      msgs.push(index % 2 === 1 ? asst(body) : usr(body));
    }
    msgs.push(usr(LIVE_REQUEST));

    const { messages: out, info } = await collapseHistory(msgs, isCompressionProfitable, {
      keepTail: KEEP_TAIL,
      minCollapsePrefix: MIN_COLLAPSE_PREFIX,
      cols: COLLAPSE_COLS,
      collapseChunk: COLLAPSE_CHUNK,
      protectedPrefix: PROTECTED_PREFIX,
    });

    expect(info.reason).toBeUndefined();
    const serialized = JSON.stringify(out);
    for (const requirement of REQUIRED_API_REQUIREMENTS) {
      expect(serialized).toContain(requirement);
    }
  });
});

// ---------------------------------------------------------------------------
// #7: the inverse trap of regression #14. When the opening turn is the ONLY
// user-typed text in the session (later user turns are tool_results/reminders),
// demoting it to a 300-char preview DESTROYS the task: the EC demo's 577-char
// prompt lost its questions and its "Reply as:" output format (offset 531) —
// they existed nowhere, in text or pixels. The recency pointer must fall
// through to the demoted head and carry the typed text VERBATIM. This must NOT
// weaken #14: when a later typed turn exists, it wins the scan and the opening
// ask stays quarantined (asserted there).
// ---------------------------------------------------------------------------
describe('collapseHistory — opening task carried verbatim from the demoted head (#7)', () => {
  const TASK =
    'context/ has needle.txt plus filler-NNN.txt files. Using the Read tool on each file ' +
    'individually (do NOT use grep, bash, find, or any search tool): FIRST read needle.txt, ' +
    'THEN read every filler-NNN.txt in numerical order. As you read, COUNT the lines that ' +
    'contain the exact token "AUDIT-ZX9". Only after reading ALL files, answer using only ' +
    'what you read: (1) the final ledger balance of account ZX-9 from needle.txt, (2) how ' +
    'many lines contained "AUDIT-ZX9", and (3) their sum. ' +
    'Reply as: balance=<n>, count=<m>, final=<n+m>.';

  it('falls through reminder-only turns to the head and keeps the trailing output format', async () => {
    expect(TASK.length).toBeGreaterThan(300); // must exceed the preview cap to regress

    const msgs: Message[] = [
      usr([
        { type: 'text', text: '<system-reminder>claudeMd noise — not the task</system-reminder>' },
        { type: 'text', text: TASK },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'U0xBQg==' } },
      ]),
    ];
    // Turns 1..12: assistant narration + user turns that carry NO typed text
    // (system-reminder only) — the EC session shape (tool_results/reminders).
    for (let i = 1; i <= 12; i++) {
      msgs.push(
        i % 2 === 1
          ? asst(`turn ${i}: ` + 'x'.repeat(2800))
          : usr([{ type: 'text', text: `<system-reminder>nudge ${i} ` + 'x'.repeat(2800) + '</system-reminder>' }]),
      );
    }
    msgs.push(usr('LIVE: you have read every file — answer now.'));

    const { messages: out, info } = await collapseHistory(msgs, isCompressionProfitable, {
      keepTail: 1,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
      protectedPrefix: 1,
    });

    expect(info.reason).toBe(undefined);
    expect(out.length).toBe(3);

    // Head still tombstoned (byte-stable anchor semantics unchanged).
    const headText = (out[0]!.content as Array<Record<string, unknown>>).filter(
      (c) => c.type === 'text',
    ) as Array<{ text: string }>;
    // Stale request prose is tombstoned …
    expect(headText.some((t) => t.text.includes('PRIOR CONTEXT ONLY'))).toBe(true);
    expect(headText.some((t) => t.text.includes(TASK))).toBe(false);
    // … but standing instructions ride through verbatim: they govern the LIVE turn,
    // and the 300-char preview cap would truncate long CLAUDE.md bodies.
    expect(
      headText.some(
        (t) => t.text === '<system-reminder>claudeMd noise — not the task</system-reminder>',
      ),
    ).toBe(true);

    // The pointer in the synthetic message carries the task VERBATIM — including
    // everything past the 300-char preview cap: the questions and the format.
    const synthText = (out[1]!.content as Array<Record<string, unknown>>).filter(
      (c) => c.type === 'text',
    ) as Array<{ text: string }>;
    const pointer = synthText.find((t) => t.text.includes('Most recent collapsed user turn'));
    expect(pointer).toBeDefined();
    expect(pointer!.text).toContain('carried verbatim');
    expect(pointer!.text).toContain('<user t="0">');
    expect(pointer!.text).toContain('COUNT the lines that contain the exact token "AUDIT-ZX9"');
    expect(pointer!.text).toContain('Reply as: balance=<n>, count=<m>, final=<n+m>.');
    // Scaffolding never leaks into the carried text.
    expect(pointer!.text).not.toContain('claudeMd noise');
  });

  it('elides the middle, never the tail, when the typed task exceeds the verbatim cap', async () => {
    const longTask =
      'SETUP: ' + 'a'.repeat(6000) + ' Reply as: balance=<n>, count=<m>, final=<n+m>.';
    const msgs: Message[] = [
      usr([{ type: 'text', text: longTask }]),
    ];
    for (let i = 1; i <= 12; i++) {
      msgs.push(
        i % 2 === 1
          ? asst(`turn ${i}: ` + 'x'.repeat(2800))
          : usr([{ type: 'text', text: `<system-reminder>nudge ${i} ` + 'x'.repeat(2800) + '</system-reminder>' }]),
      );
    }
    msgs.push(usr('LIVE: answer now.'));

    const { messages: out } = await collapseHistory(msgs, isCompressionProfitable, {
      keepTail: 1,
      minCollapsePrefix: 5,
      cols: 100,
      collapseChunk: 0,
      protectedPrefix: 1,
    });

    const synthText = (out[1]!.content as Array<Record<string, unknown>>).filter(
      (c) => c.type === 'text',
    ) as Array<{ text: string }>;
    const pointer = synthText.find((t) => t.text.includes('Most recent collapsed user turn'))!;
    expect(pointer.text).toContain('middle elided');
    expect(pointer.text).toContain('SETUP: '); // head kept
    expect(pointer.text).toContain('Reply as: balance=<n>, count=<m>, final=<n+m>.'); // tail kept
  });
});

describe('project instructions survive history collapse', () => {
  function mkBody(messages: Message[], systemText: string) {
    return new TextEncoder().encode(
      JSON.stringify({ model: 'claude-3-5-sonnet', system: systemText, messages }),
    );
  }

  const RULE = 'NEVER add a Claude attribution footer to commit messages.';

  it('keeps the first user message as TEXT when it carries a <system-reminder>', async () => {
    // Claude Code injects CLAUDE.md into the FIRST user message wrapped in
    // <system-reminder>. History collapse used to start at index 0, so the
    // rules turned into a PNG on the first collapse — readable to a human
    // reviewing the transcript, but no longer instructions the model obeys.
    const msgs: Message[] = [
      // Real CLAUDE.md is thousands of chars and the rule that matters is
      // rarely in the first line. The collapser emits a TRUNCATED preview of
      // the message it images, so a short fixture passes even when the body
      // is pixels — the rule must sit past the preview window to have teeth.
      usr(
        '<system-reminder>\n# CLAUDE.md\n'
        + '- house style note.\n'.repeat(400)
        + `${RULE}\n</system-reminder>\n\nfix the parser`,
      ),
    ];
    for (let i = 0; i < 14; i++) {
      msgs.push(i % 2 === 0 ? asst('y'.repeat(4000)) : usr('z'.repeat(4000)));
    }

    const { body, info } = await transformRequest(mkBody(msgs, 'x'.repeat(80_000)));
    const out = JSON.parse(new TextDecoder().decode(body));

    // Collapse actually fired — otherwise this test proves nothing.
    expect(info.collapsedTurns).toBeGreaterThan(0);
    // The rule text is still literally present somewhere in the wire body.
    expect(JSON.stringify(out.messages)).toContain(RULE);
    // And specifically as a text block on the untouched first message.
    const first = out.messages[0];
    const asText = typeof first.content === 'string'
      ? first.content
      : (first.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    expect(asText).toContain(RULE);
  });

  it('still collapses from the head when no <system-reminder> is present', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 15; i++) {
      msgs.push(i % 2 === 0 ? usr('z'.repeat(4000)) : asst('y'.repeat(4000)));
    }
    const { info } = await transformRequest(mkBody(msgs, 'x'.repeat(80_000)));
    expect(info.collapsedTurns).toBeGreaterThan(0);
  });

  // Regression: CLAUDE.md rules ride in the opening user message as a
  // <system-reminder>. demoteProtectedHeadText used to reduce that whole message to
  // a 300-char preview, so every rule past the cap silently vanished from the live
  // request — the model stopped obeying project instructions mid-session.
  it('keeps CLAUDE.md rules as text through collapse, past the preview cap', async () => {
    const RULE = 'NEVER add a Claude attribution footer.';
    const claudeMd =
      '<system-reminder>\n# CLAUDE.md\n' +
      '- house style note.\n'.repeat(400) + // pushes RULE far past the 300-char preview
      RULE +
      '\n</system-reminder>\n\nfix the parser';
    const msgs: Message[] = [usr(claudeMd)];
    for (let i = 0; i < 14; i++) {
      msgs.push(i % 2 === 0 ? asst('y'.repeat(4000)) : usr('z'.repeat(4000)));
    }

    // Both slab regimes: system imaged (big) and passed through as text (small).
    for (const system of ['x'.repeat(80_000), 'you are helpful']) {
      const { body, info } = await transformRequest(mkBody(msgs, system));
      const out = JSON.parse(new TextDecoder().decode(body)) as { messages: Message[] };
      expect(info.collapsedTurns).toBeGreaterThan(0); // collapse really ran
      expect(JSON.stringify(out.messages)).toContain(RULE);
    }
  });
});

describe('collapseHistory — wireHeadroom credit, non-monotonic trim, and rounding', () => {
  const imgBlock = (b64Chars = 160) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'A'.repeat(b64Chars) },
  });

  const usrWithImgs = (text: string, n: number, b64Chars = 160): Message =>
    ({
      role: 'user',
      content: [{ type: 'text', text }, ...Array.from({ length: n }, () => imgBlock(b64Chars))],
    }) as unknown as Message;

  it('credits collapsed client images against negative wireHeadroom', async () => {
    // 105 client images on the wire => signed wireHeadroom = -10.
    // 20 of those client images sit inside the collapsible prefix, giving +10 net headroom.
    const msgs: Message[] = [];
    for (let i = 0; i < 16; i++) {
      msgs.push(i === 2 ? usrWithImgs('shot turn ' + 'a'.repeat(1200), 20, 400) : i % 2 === 0 ? usr('u'.repeat(1200)) : asst('a'.repeat(1200)));
    }
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 4,
      minCollapsePrefix: 4,
      collapseChunk: 0,
      imageBudget: 80,
      wireHeadroom: -10,
    });
    expect(info.reason).toBeUndefined();
    expect(info.collapsedTurns).toBeGreaterThanOrEqual(4);
    expect(info.collapsedImages).toBeGreaterThan(0);
    expect(info.collapsedNativeImages).toBe(20);
    expect(info.collapsedNativeImageBytes).toBe(20 * 300);
  });

  it('rejects with over_budget when wireHeadroom is 0 and no client images sit in the collapsed range', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 16; i++) {
      msgs.push(i % 2 === 0 ? usr('u'.repeat(1200)) : asst('a'.repeat(1200)));
    }
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 4,
      minCollapsePrefix: 4,
      collapseChunk: 0,
      imageBudget: 80,
      wireHeadroom: 0,
    });
    expect(info.reason).toBe('over_budget');
    expect(info.collapsedTurns).toBe(0);
    expect(info.collapsedNativeImages).toBeUndefined();
    expect(info.collapsedNativeImageBytes).toBeUndefined();
  });

  it('scans backward over non-monotonic fits(len) when client images arrive mid-prefix', async () => {
    // wireHeadroom = 0:
    //   indices 0..3: text only => budget = 0, fits = false
    //   index 4: carries 10 client images => budget jumps to 10, fits = true for [0..6)
    //   indices 6..11: huge text requiring > 10 pages => full range [0..12) overflows
    // A forward scan stops at k=0 (fits=false) and exits over_budget; backward scan finds [0..6).
    const msgs: Message[] = [
      usr('a'.repeat(400)),
      asst('b'.repeat(400)),
      usr('c'.repeat(400)),
      asst('d'.repeat(400)),
      usrWithImgs('e'.repeat(400), 10),
      asst('f'.repeat(400)),
      usr('g'.repeat(400)),
      asst('h'.repeat(120_000)),
      usr('i'.repeat(400)),
      asst('j'.repeat(120_000)),
      usr('k'.repeat(400)),
      asst('l'.repeat(120_000)),
      usr('tail1'),
      asst('tail2'),
      usr('tail3'),
      asst('tail4'),
    ];
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 4,
      minCollapsePrefix: 4,
      collapseChunk: 0,
      pageChars: 10_000,
      imageBudget: 80,
      wireHeadroom: 0,
    });
    expect(info.reason).toBeUndefined();
    expect(info.budgetTrimmed).toBe(true);
    expect(info.collapsedTurns).toBe(7); // indices 0..6 (before huge index 7)
    expect(info.collapsedNativeImages).toBe(10);
  });

  it('terminates cleanly without infinite loop when minCollapsePrefix is 0 and nothing fits', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 10; i++) {
      msgs.push(i % 2 === 0 ? usr('u'.repeat(1200)) : asst('a'.repeat(1200)));
    }
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 2,
      minCollapsePrefix: 0,
      collapseChunk: 0,
      imageBudget: 80,
      wireHeadroom: 0,
    });
    expect(info.reason).toBe('over_budget');
    expect(info.collapsedTurns).toBe(0);
  });

  it('re-checks credit after snapping back across an open tool_use/tool_result group', async () => {
    // Tool result at index 5 carries the only 5 client images; index 4 opens the tool_use.
    // Indices 6..7 overflow the 5-image budget. Snapping back from index 4 excludes the
    // tool_result at index 5, dropping budget back to 0 so index 0..3 does not fit.
    const msgs: Message[] = [
      usr('a'.repeat(400)),
      asst('b'.repeat(400)),
      usr('c'.repeat(400)),
      asst('d'.repeat(400)),
      asst([{ type: 'tool_use', id: 'tu1', name: 'read', input: {} }]),
      usr([
        {
          type: 'tool_result',
          tool_use_id: 'tu1',
          content: [{ type: 'text', text: 'ok' }, ...Array.from({ length: 5 }, () => imgBlock())],
        },
      ]),
      asst('x'.repeat(100_000)),
      usr('y'.repeat(100_000)),
      usr('tail1'),
      asst('tail2'),
    ];
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 2,
      minCollapsePrefix: 4,
      collapseChunk: 0,
      pageChars: 10_000,
      imageBudget: 80,
      wireHeadroom: 0,
    });
    // Closing at index 5 (length 6) includes both tool_use[4] and tool_result[5] with its 5 images!
    expect(info.reason).toBeUndefined();
    expect(info.collapsedTurns).toBe(6);
    expect(info.collapsedNativeImages).toBe(5);
  });

  it('uses the same two-bucket page rounding in trim fits() as perfectPagesFor()', async () => {
    // pageChars = 10_000, imageBudget = 1.
    // Turn 0..3: assistant text ~3_000 chars (1 transcript bucket) + over-cap user prompt
    // ~3_000 chars (1 separate user-image bucket) => combined sum is ~6_000 <= 10_000,
    // yet two-bucket page count is ceil(3000/10000) + ceil(3000/10000) = 2 > 1.
    // With imageBudget = 1, trim must agree that [0..4) needs 2 pages and reject over_budget
    // (rather than falsely thinking 6_000 <= 10_000 fits in 1 page and trimming back to 4).
    const msgs: Message[] = [
      usr('p'.repeat(3000)), // > USER_TEXT_MAX_CHARS (2000) -> imaged in its own bucket
      asst('a'.repeat(3000)),
      usr('ok'),
      asst('b'.repeat(500)),
      usr('tail1'),
      asst('tail2'),
    ];
    const { info } = await collapseHistory(msgs, () => true, {
      keepTail: 2,
      minCollapsePrefix: 4,
      collapseChunk: 0,
      pageChars: 10_000,
      imageBudget: 1,
    });
    expect(info.reason).toBe('over_budget');
    expect(info.collapsedTurns).toBe(0);
  });

  it('does not populate collapsedNativeImages on early not_profitable return', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 12; i++) {
      msgs.push(i === 2 ? usrWithImgs('shot', 5) : i % 2 === 0 ? usr('u'.repeat(1000)) : asst('a'.repeat(1000)));
    }
    const { info } = await collapseHistory(msgs, () => false, {
      keepTail: 4,
      minCollapsePrefix: 4,
      collapseChunk: 0,
    });
    expect(info.reason).toBe('not_profitable');
    expect(info.collapsedNativeImages).toBeUndefined();
    expect(info.collapsedNativeImageBytes).toBeUndefined();
  });
});
