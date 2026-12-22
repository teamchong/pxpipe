/**
 * The Gemini planner must not pin a user turn that is already native text.
 *
 * `planGoogleHistory` carries the active user turns into the collapsed block as
 * text so a request trapped in the history image is not OCR-only. That carry is
 * only ever needed for turns INSIDE the collapsed span: everything outside it is
 * passed through as an original `contents` entry, so it is already in the request
 * verbatim.
 *
 * The pin was gated on `collapsedActiveIndices` (the active chain members that
 * fall inside the span) but then built from `activeUserIndices` (the whole chain).
 * So an interjection sitting in the KEPT TAIL took the pinned branch whenever any
 * ancestor prompt happened to be in range, and its text went upstream three
 * times: natively in the tail, again verbatim inside the pinned block (up to
 * LATEST_COLLAPSED_USER_VERBATIM_CHARS = 4000), and once more in the guard's
 * 600-char echo.
 *
 * Both sibling statements of the rule are explicit. openai-history.ts marks it
 * CRITICAL: "pin ONLY when the latest user turn falls INSIDE the collapse range.
 * If it sits in the kept tail (ordinary interactive turn) it is already native
 * text". And `buildLiveRequestGuard` documents its no-pin form as the branch for
 * exactly that case -- "interactive shape, where the latest user turn is already
 * native text in the kept tail".
 *
 * Observed before the fix, one long session, same two user turns:
 *
 *   live turn's position   copies of its text sent upstream
 *   kept tail              3  (native + pinned verbatim + guard echo)
 *   inside collapse span   3  (pinned verbatim + guard echo + factsheet) <- correct
 *
 * Contract being verified:
 *   - A live turn in the kept tail is sent once, and the pinned block is absent.
 *   - A live turn inside the collapsed span is still pinned, unchanged.
 *   - Nothing that exists only as pixels loses its text carry.
 */

import { describe, expect, it } from 'vitest';

import { transformGoogleGenerateContent } from '../src/core/google.js';

const MODEL = 'gemini-4-flash';

const PARENT =
  'PARENT_PROMPT_MARKER Build the exporter and reply as: a bullet list. '
  + 'Detail line. '.repeat(40);
const LIVE = 'LIVE_INTERJECTION_MARKER actually use tabs not spaces everywhere.';

const SYSTEM = { parts: [{ text: 'You are a coding agent. '.repeat(200) }] };

/** A user turn Gemini clients send mid-task; `isInterjection` keys on this header. */
const interjection = (text: string) => ({
  role: 'user',
  parts: [{
    text: '<system-notice>User interjection during work\n' + text
      + '\n[User interjection supersedes conflicting prior instructions.]</system-notice>',
  }],
});

/** One model call plus its tool result, the bulk that pushes history over the cap. */
const toolPair = (i: number) => ([
  { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: `src/f${i}.ts` } } }] },
  {
    role: 'user',
    parts: [{
      functionResponse: {
        name: 'read_file',
        response: { content: `file ${i} contents. ${'lorem ipsum dolor sit amet. '.repeat(60)}` },
      },
    }],
  },
]);

interface OutContent { role: string; parts?: Array<{ text?: string }> }

async function send(contents: unknown[]) {
  const body = new TextEncoder().encode(JSON.stringify({ systemInstruction: SYSTEM, contents }));
  const result = await transformGoogleGenerateContent(body, MODEL, { compress: true });
  const raw = new TextDecoder().decode(result.body);
  const out = JSON.parse(raw) as { contents: OutContent[] };
  // Count in the DECODED part texts: the raw JSON escapes newlines, which breaks
  // any multi-line match against the body string.
  const partTexts = out.contents.flatMap(
    (c) => (c.parts ?? []).map((part) => part.text).filter((t): t is string => typeof t === 'string'),
  );
  const joined = partTexts.join('\n');
  return {
    info: result.info,
    contents: out.contents,
    partTexts,
    copies: (marker: string) => joined.split(marker).length - 1,
    pinned: /===== CURRENT USER REQUEST \(live/.test(joined),
    pinnedBlock: () =>
      /===== CURRENT USER REQUEST \(live[^\n]*=====\n([\s\S]*?)===== END CURRENT USER REQUEST =====/
        .exec(joined)?.[1] ?? '',
  };
}

describe('a live turn in the kept tail is not pinned', () => {
  /** Parent prompt at t=0 (collapsed), long tool loop, interjection last (kept tail). */
  const tailShape = [
    { role: 'user', parts: [{ text: PARENT }] },
    ...Array.from({ length: 14 }, (_, i) => toolPair(i)).flat(),
    interjection(LIVE),
  ];

  it('sends the live request exactly once', async () => {
    const out = await send(tailShape);

    expect(out.info.compressed).toBe(true);
    expect(out.copies('LIVE_INTERJECTION_MARKER')).toBe(1);
  });

  it('omits the pinned block, as buildLiveRequestGuard documents for this shape', async () => {
    const out = await send(tailShape);

    expect(out.pinned).toBe(false);
  });

  it('leaves the live turn itself untouched in the kept tail', async () => {
    const out = await send(tailShape);
    const last = out.contents[out.contents.length - 1]!;

    expect(last.role).toBe('user');
    expect((last.parts ?? []).some((p) => p.text?.includes(LIVE))).toBe(true);
  });

  it('does not drop the collapsed parent prompt from the request', async () => {
    const out = await send(tailShape);

    // It is rendered into the history image at full fidelity; the factsheet still
    // names it. What must not happen is a SECOND verbatim copy as text.
    expect(out.copies('PARENT_PROMPT_MARKER')).toBe(1);
  });
});

describe('a live turn inside the collapsed span is still pinned', () => {
  /** Interjection at t=2, then a tool loop long enough to bury it in the span. */
  const inRangeShape = [
    { role: 'user', parts: [{ text: PARENT }] },
    { role: 'model', parts: [{ text: 'ok' }] },
    interjection(LIVE),
    ...Array.from({ length: 24 }, (_, i) => toolPair(i)).flat(),
  ];

  it('pins it, because here the image is its only other carrier', async () => {
    const out = await send(inRangeShape);

    expect(out.info.compressed).toBe(true);
    expect(out.pinned).toBe(true);
  });

  it('pins the whole active chain verbatim, parent included', async () => {
    const out = await send(inRangeShape);
    const block = out.pinnedBlock();

    expect(block).toContain('PARENT_PROMPT_MARKER');
    expect(block).toContain('LIVE_INTERJECTION_MARKER');
  });

  it('keeps neither turn as a native contents entry', async () => {
    const out = await send(inRangeShape);
    const native = out.contents.slice(1).flatMap((c) => c.parts ?? [])
      .filter((p) => typeof p.text === 'string' && p.text.includes('LIVE_INTERJECTION_MARKER'));

    expect(native).toHaveLength(0);
  });
});
