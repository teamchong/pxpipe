/**
 * The OpenAI wires must pick the session anchor by the same rule as Messages.
 *
 * session-state.ts's `sessionAnchorText` skips a text block that is wholly a
 * harness envelope and states the cost of not doing so: such a block is
 * "boilerplate the client injects into every session (omp opens each one with the
 * same `<system-notice>` device inventory...), so keying on them merges every
 * concurrent session into one record, and each session's cache outcomes then
 * re-cut the others' history grids". README lists omp on the OpenAI Responses
 * wire, so this is a supported client on a wire that did not apply the rule.
 *
 * transform.ts routes its `firstUserText` through that helper. openai.ts did not:
 * it returned the FIRST user message's joined text, capped at 4 KiB. Two separate
 * bugs followed from one line -- the envelope was never skipped, and because the
 * cap ran AFTER joining, an envelope longer than 4 KiB truncated the user's own
 * prompt away even when the prompt shared the turn.
 *
 * Observed before the fix, two unrelated sessions behind one 7390-char
 * `<system-notice>`:
 *
 *   wire       envelope in its own turn   envelope + prompt in one turn
 *   Messages   distinct                   distinct
 *   Chat       SAME hash                  SAME hash
 *   Responses  SAME hash                  SAME hash
 *
 * `firstUserSha8` keys the dashboard's per-session totals and the session-state
 * record that proxy.ts writes through markCacheDead / noteCacheOutcome on every
 * wire, so a collision merges unrelated sessions in both.
 *
 * Contract being verified:
 *   - Two sessions behind one envelope get distinct anchors, in both layouts.
 *   - A short envelope is skipped too -- this is not only about the 4 KiB cap.
 *   - An all-envelope opening still yields an anchor (the helper's own fallback).
 *   - The ordinary no-envelope shapes are unchanged.
 */

import { describe, expect, it } from 'vitest';

import {
  transformOpenAIChatCompletions,
  transformOpenAIResponses,
} from '../src/core/openai.js';
import { transformRequest } from '../src/core/transform.js';

const MODEL = 'gpt-6-astra';
const SYSTEM = 'You are an agent. '.repeat(400);

/** omp-shaped boilerplate: identical in every session, and past the 4 KiB cap. */
const LONG_NOTICE = '<system-notice>\nDevice inventory:\n'
  + Array.from(
    { length: 120 },
    (_, i) => `  device-${i}: sensor model X${i} firmware 4.2.1 location rack-${i % 7}`,
  ).join('\n')
  + '\n</system-notice>';

/** The same rule has to apply below the cap, where no truncation is involved. */
const SHORT_NOTICE = '<system-reminder>project rules: use tabs</system-reminder>';

const A = 'session A: audit the rack-3 sensors';
const B = 'session B: rewrite the firmware notes';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

type Layout = 'own-turn' | 'same-turn';

async function chatAnchor(envelope: string, prompt: string, layout: Layout) {
  const messages = layout === 'same-turn'
    ? [{ role: 'user', content: [{ type: 'text', text: envelope }, { type: 'text', text: prompt }] }]
    : [
        { role: 'user', content: [{ type: 'text', text: envelope }] },
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ];
  const out = await transformOpenAIChatCompletions(
    enc({ model: MODEL, messages: [{ role: 'system', content: SYSTEM }, ...messages] }),
    MODEL,
    { compress: true },
  );
  return out.info.firstUserSha8;
}

async function responsesAnchor(envelope: string, prompt: string, layout: Layout) {
  const input = layout === 'same-turn'
    ? [{ role: 'user', content: [{ type: 'input_text', text: envelope }, { type: 'input_text', text: prompt }] }]
    : [
        { role: 'user', content: [{ type: 'input_text', text: envelope }] },
        { role: 'user', content: [{ type: 'input_text', text: prompt }] },
      ];
  const out = await transformOpenAIResponses(
    enc({ model: MODEL, instructions: SYSTEM, input }),
    MODEL,
    { compress: true },
  );
  return out.info.firstUserSha8;
}

async function messagesAnchor(envelope: string, prompt: string, layout: Layout) {
  const messages = layout === 'same-turn'
    ? [{ role: 'user', content: [{ type: 'text', text: envelope }, { type: 'text', text: prompt }] }]
    : [
        { role: 'user', content: [{ type: 'text', text: envelope }] },
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ];
  const out = await transformRequest(
    enc({ model: 'claude-opus-4-5', system: SYSTEM, messages }),
    { compress: true },
  );
  return out.info.firstUserSha8;
}

const WIRES = [
  ['chat', chatAnchor],
  ['responses', responsesAnchor],
  ['messages', messagesAnchor],
] as const;

describe.each(WIRES)('%s: two sessions behind one envelope stay distinct', (_name, anchor) => {
  it.each(['own-turn', 'same-turn'] as const)(
    'long envelope, %s layout',
    async (layout) => {
      const a = await anchor(LONG_NOTICE, A, layout);
      const b = await anchor(LONG_NOTICE, B, layout);

      expect(a).toBeDefined();
      expect(a).not.toBe(b);
    },
  );

  it('short envelope is skipped too, not only one past the 4 KiB cap', async () => {
    const a = await anchor(SHORT_NOTICE, A, 'own-turn');
    const b = await anchor(SHORT_NOTICE, B, 'own-turn');

    expect(a).not.toBe(b);
  });

  it('the anchor is the prompt itself, so the two layouts agree', async () => {
    const own = await anchor(LONG_NOTICE, A, 'own-turn');
    const same = await anchor(LONG_NOTICE, A, 'same-turn');

    expect(own).toBe(same);
  });
});

describe('unchanged shapes', () => {
  it('an all-envelope opening still produces an anchor', async () => {
    // sessionAnchorText: "When every block is an envelope, the first one is still
    // better than no key." Collisions there are correct -- the sessions really are
    // indistinguishable at this point.
    const chat = await chatAnchor(LONG_NOTICE, LONG_NOTICE, 'own-turn');

    expect(chat).toBeDefined();
    expect(chat).toMatch(/^[0-9a-f]{8}$/);
  });

  it('an ordinary prompt with no envelope is unaffected on both OpenAI wires', async () => {
    const chatA = await chatAnchor('plain opening prompt', A, 'own-turn');
    const chatB = await chatAnchor('plain opening prompt', B, 'own-turn');
    const responsesA = await responsesAnchor('plain opening prompt', A, 'own-turn');

    // First block is already a real prompt, so it is the anchor on every wire.
    expect(chatA).toBe(chatB);
    expect(responsesA).toBe(chatA);
  });

  it('a bare string input on Responses still anchors on that string', async () => {
    const one = await transformOpenAIResponses(
      enc({ model: MODEL, instructions: SYSTEM, input: A }), MODEL, { compress: true });
    const two = await transformOpenAIResponses(
      enc({ model: MODEL, instructions: SYSTEM, input: B }), MODEL, { compress: true });

    expect(one.info.firstUserSha8).toBeDefined();
    expect(one.info.firstUserSha8).not.toBe(two.info.firstUserSha8);
  });
});
