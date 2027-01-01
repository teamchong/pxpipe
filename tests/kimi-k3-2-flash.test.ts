/**
 * Kimi K3.2 Flash native 14px profile.
 * Kept out of openai-gpt5.test.ts so Kimi is not mixed with GPT fixtures.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transformOpenAIChatCompletions } from '../src/core/openai.js';
import { DEFAULT_GPT_PROFILE, resolveGptProfile } from '../src/core/gpt-model-profiles.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const BIG_SLAB = 'You are a coding agent with detailed instructions. '.repeat(80);

let ambientPxpipeModels: string | undefined;
beforeEach(() => {
  ambientPxpipeModels = process.env.PXPIPE_MODELS;
  delete process.env.PXPIPE_MODELS;
});
afterEach(() => {
  if (ambientPxpipeModels === undefined) delete process.env.PXPIPE_MODELS;
  else process.env.PXPIPE_MODELS = ambientPxpipeModels;
});

describe('resolveGptProfile (Kimi K3.2 Flash)', () => {
  it('uses native 14px packing and measured mpix vision pricing for qualified and bare ids', () => {
    for (const id of [
      'moonshotai/Kimi-K3.2-Flash',
      'moonshotai/kimi-k3.2-flash',
      'kimi-k3.2-flash',
      'kimi-k3.2-flash-preview',
    ]) {
      const p = resolveGptProfile(id);
      expect(p.stripCols).toBe(84);
      expect(p.maxHeightPx).toBe(512);
      expect(p.style.font).toBe('jetbrains-mono-14');
      expect(p.vision).toEqual({ regime: 'mpix', tokensPerMegapixel: 613 });
      expect(p.history.maxImages).toBe(32);
      expect(p.history.keepTail).toBe(1);
      expect(p.history.minCollapseTokens).toBe(0);
      expect(p.history.minCollapsePrefix).toBe(1);
      expect(p.history.responsesMode).toBe('mixed');
    }
  });

  it('does not leak the 14px profile to other Kimi variants', () => {
    for (const id of ['kimi-k3', 'moonshotai/kimi-k3', 'moonshotai/Kimi-K3.1-Pro']) {
      expect(resolveGptProfile(id)).toBe(DEFAULT_GPT_PROFILE);
    }
  });

  it('compresses OpenAI chat completions for moonshotai/Kimi-K3.2-Flash', async () => {
    const body = enc.encode(JSON.stringify({
      model: 'moonshotai/Kimi-K3.2-Flash',
      messages: [
        { role: 'system', content: BIG_SLAB },
        { role: 'user', content: 'Summarize the instructions.' },
      ],
    }));
    const result = await transformOpenAIChatCompletions(body, { minCompressChars: 1 });
    expect(result.info.compressed).toBe(true);
    const out = JSON.parse(dec.decode(result.body)) as { messages: Array<{ content: unknown }> };
    const imageParts = out.messages.flatMap((m) =>
      Array.isArray(m.content)
        ? (m.content as Array<{ type?: string }>).filter((p) => p.type === 'image_url')
        : [],
    );
    expect(imageParts.length).toBeGreaterThan(0);
  });
});
