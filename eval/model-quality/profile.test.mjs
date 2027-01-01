import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveGptProfile, renderProfileFixture, profileRecipe, sha256, assertBuildFresh } from './profile-render.mjs';
import { hexFixtures, gistFixtures, arithmeticFixtures } from './fixtures.mjs';
import { grade } from './tasks.mjs';
import { renderTextToPngs, reflow, neutralizeSentinel } from '../../dist/core/render.js';
import { factSheetText } from '../../dist/core/factsheet.js';
import { openAIImageDetail, historyFactSheet } from '../../dist/core/openai.js';
import { summarize, normalizedUsage } from './summarize.mjs';
import { inferenceSettings } from './clients.mjs';
import { buildAgyEnv, agyUsageToMetadata, parseAgyOutput } from '../gemini-profile/gemini-client.mjs';
import { buildCodexEnv, buildCodexArgs, codexUsageToResponses, parseCodexOutput } from './codex-client.mjs';
import { anthropicMessagesEndpoint } from '../sol-profile/responses-client.mjs';

test('built modules are fresh before paid evaluation', () => assertBuildFresh());

for (const model of [
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-6.1-sol',
  'grok-4.6',
  'grok-4.7',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-carbon',
  'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-helium',
  'claude-fable-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5',
  'workers-ai/@cf/qwen/qwen3.8-27b', '@cf/zai-org/glm-5.3-flash', 'unknown-model',
]) {
  test(`${model}: eval uses the runtime profile and exact renderer bytes`, async () => {
    const p = resolveGptProfile(model);
    const source = 'The selected package is immer.\nACTIVE_PORT=8431\nThe exact id is ab91cd45ef67.';
    for (const purpose of ['content', 'history']) {
      const got = await renderProfileFixture(source, model, purpose);
      const config = profileRecipe(model, purpose);
      assert.deepEqual(config.profile, p);
      assert.equal(config.cols, purpose === 'history' ? p.historyStripCols ?? p.stripCols : p.stripCols);
      assert.deepEqual(config.style, purpose === 'history' ? p.historyStyle ?? p.style : p.style);
      assert.equal(config.maxHeightPx, p.maxHeightPx);
      const safe = neutralizeSentinel(source);
      const expected = await renderTextToPngs(config.reflow ? reflow(safe) ?? safe : safe, config.cols, config.style, config.maxHeightPx);
      assert.deepEqual(got.provenance.images.map(im => im.sha256), expected.map(im => sha256(im.png)));
      assert.equal(got.provenance.factsheetHash, sha256(purpose === 'history' ? historyFactSheet(source, p) : factSheetText(source, p.factSheetFormat)));
      assert.equal(got.provenance.detail, openAIImageDetail(model));
    }
  });
}
test('runtime profile overrides propagate without separate eval geometry', async () => {
  const old = process.env.PXPIPE_GPT_PROFILES;
  try {
    process.env.PXPIPE_GPT_PROFILES = JSON.stringify({ 'gpt-6-astra': {
      stripCols: 90, maxHeightPx: 512, style: { font: 'jetbrains-mono-14' }, factSheetFormat: 'full',
      history: { reflow: false },
    } });
    const got = await renderProfileFixture('line one\nport 4500', 'gpt-6-astra', 'history');
    assert.equal(got.provenance.recipe.cols, 90);
    assert.equal(got.provenance.recipe.maxHeightPx, 512);
    assert.equal(got.provenance.recipe.style.font, 'jetbrains-mono-14');
    assert.equal(got.provenance.recipe.reflow, false);
    assert.equal(got.provenance.recipe.factSheetFormat, 'full');
  } finally {
    if (old === undefined) delete process.env.PXPIPE_GPT_PROFILES; else process.env.PXPIPE_GPT_PROFILES = old;
  }
});
test('shared source fixture has 15 unique unmarked targets at varying depths', () => {
  const hex = hexFixtures();
  assert.deepEqual(hex, hexFixtures());
  assert.deepEqual(hex, JSON.parse(readFileSync(new URL('./hex-source.json', import.meta.url), 'utf8')));
  assert.notDeepEqual(hex.pages, hexFixtures(1234).pages);
  assert.equal(hex.trials.length, 15);
  const records = hex.pages.flatMap(p => p.split('\n').slice(1).map(s => JSON.parse(s)));
  assert.equal(new Set(records.map(r => r.id)).size, 445);
  assert.equal(new Set(records.map(r => r.dur_ms)).size, 445);
  assert(new Set(hex.trials.map(t => t.row)).size > 5);
  assert(!hex.pages.some(p => p.includes('target')));
  for (const t of hex.trials) {
    const matches = records.filter(r => r.dur_ms === t.dur);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, t.gold);
  }
  assert.equal(arithmeticFixtures().rows.length, 100);
  const gist = gistFixtures();
  assert.equal(gist.flatMap(s => s.probes).filter(p => p.type !== 'unanswerable').length, 98);
  assert.equal(gist.flatMap(s => s.probes).filter(p => p.type === 'unanswerable').length, 16);
  assert.equal(gist.filter(s => s.tier === 'work3').flatMap(s => s.probes).length, 18);
});
test('GPT-6 history preserves the same native-opaque overflow as normal requests', async () => {
  const source = Array.from({ length: 200 }, (_, i) => `record id=${(100000000 + i).toString(16).padStart(12, '0')} status=ok`).join('\n');
  const p = resolveGptProfile('gpt-6-astra');
  const expected = historyFactSheet(source, p);
  assert(expected.length > factSheetText(source, p.factSheetFormat).length);
  const got = await renderProfileFixture(source, 'gpt-6-astra', 'history');
  assert.equal(got.provenance.factsheetHash, sha256(expected));
  assert(got.parts.some(p => p.type === 'input_text' && p.text === expected));
});
test('common grading rejects malformed arrays and hex answer lists', () => {
  const hex = { meta: { suite: 'hex', gold: 'abc123def456' } };
  assert.equal(grade(hex, 'abc123def456').ok, true);
  assert.equal(grade(hex, 'abc123def456 or 123456abcdef').ok, false);
  assert.throws(() => grade({ meta: { suite: 'gist', probes: [{ gold: 'x' }] } }, 'no JSON'));
  assert.throws(() => summarize({ manifest: { protocol: 'legacy' } }), /Legacy/);
});
test('all standard provider launchers delegate to the common runner', () => {
  for (const family of ['sol', 'grok', 'gemini', 'qwen', 'glm']) {
    for (const suite of ['novel-arithmetic', 'gist-recall', 'verbatim-hex']) {
      const source = readFileSync(new URL(`../${family}-profile/${suite}.mjs`, import.meta.url), 'utf8');
      assert(source.includes("../model-quality/run.mjs"));
      assert(!source.includes('renderTextToPngs'));
      assert(!source.includes('page${'));
    }
  }
});
test('agy CLI adapter scrubs proxy/parent env and maps usage to Gemini usageMetadata', () => {
  const cleaned = buildAgyEnv({
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://127.0.0.1:64720',
    https_proxy: 'http://127.0.0.1:64720',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    PXPIPE: '1',
    PXPIPE_MODELS: 'claude-fable-5',
    ANTIGRAVITY_CONVERSATION_ID: 'abc',
    OPENAI_BASE_URL: 'http://127.0.0.1:47821',
    HOME: '/Users/test',
  });
  assert.deepEqual(cleaned, { PATH: '/usr/bin', HOME: '/Users/test' });

  const meta = agyUsageToMetadata({ input_tokens: 12547, output_tokens: 665, thinking_tokens: 465, cache_read_tokens: 7175 });
  assert.deepEqual(meta, {
    promptTokenCount: 19722,
    candidatesTokenCount: 200,
    thoughtsTokenCount: 465,
    cachedContentTokenCount: 7175,
  });
  assert.deepEqual(normalizedUsage(meta, 'gemini'), {
    inputTokens: 19722,
    outputTokens: 665,
    reasoningTokens: 465,
    cachedTokens: 7175,
    cacheWriteTokens: 0,
  });

  const parsed = parseAgyOutput(JSON.stringify({
    status: 'SUCCESS',
    response: '  007653054bdf  ',
    usage: { input_tokens: 100, output_tokens: 30, thinking_tokens: 20, cache_read_tokens: 50 },
  }));
  assert.equal(parsed.text, '007653054bdf');
  assert.equal(parsed.usage.promptTokenCount, 150);

  const oldCli = process.env.AGY_CLI;
  const oldEff = process.env.AGY_EFFORT;
  try {
    process.env.AGY_CLI = '1';
    delete process.env.AGY_EFFORT;
    assert.deepEqual(inferenceSettings('gemini-4-hydrogen'), { family: 'gemini', reasoning: 'provider-default' });
    process.env.AGY_EFFORT = 'high';
    assert.deepEqual(inferenceSettings('gemini-4-hydrogen'), { family: 'gemini', reasoning: 'high' });
  } finally {
    if (oldCli === undefined) delete process.env.AGY_CLI; else process.env.AGY_CLI = oldCli;
    if (oldEff === undefined) delete process.env.AGY_EFFORT; else process.env.AGY_EFFORT = oldEff;
  }
});

test('anthropicMessagesEndpoint resolves direct upstream and refuses pxpipe port', () => {
  const oldUp = process.env.ANTHROPIC_UPSTREAM;
  const oldBase = process.env.ANTHROPIC_BASE_URL;
  try {
    delete process.env.ANTHROPIC_UPSTREAM;
    delete process.env.ANTHROPIC_BASE_URL;
    assert.equal(anthropicMessagesEndpoint(), null);

    process.env.ANTHROPIC_UPSTREAM = 'http://127.0.0.1:49449/anthropic';
    assert.equal(anthropicMessagesEndpoint(), 'http://127.0.0.1:49449/anthropic/v1/messages');

    process.env.ANTHROPIC_UPSTREAM = 'http://127.0.0.1:49449/anthropic/v1';
    assert.equal(anthropicMessagesEndpoint(), 'http://127.0.0.1:49449/anthropic/v1/messages');

    process.env.ANTHROPIC_UPSTREAM = 'http://127.0.0.1:47821/anthropic';
    assert.throws(() => anthropicMessagesEndpoint(), /refuse pxpipe/);
  } finally {
    if (oldUp === undefined) delete process.env.ANTHROPIC_UPSTREAM; else process.env.ANTHROPIC_UPSTREAM = oldUp;
    if (oldBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = oldBase;
  }
});

test('codex CLI adapter scrubs proxy/API-key env, builds isolated args, and maps usage', () => {
  const cleaned = buildCodexEnv({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    CODEX_HOME: '/Users/test/.codex',
    HTTP_PROXY: 'http://127.0.0.1:64720',
    https_proxy: 'http://127.0.0.1:64720',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    PXPIPE: '1',
    OPENAI_BASE_URL: 'http://127.0.0.1:47821',
    OPENAI_API_KEY: 'sk-test',
    CODEX_BASE_URL: 'http://127.0.0.1:47821',
    CODEX_THREAD_ID: 'thread-123',
  });
  assert.deepEqual(cleaned, { PATH: '/usr/bin', HOME: '/Users/test', CODEX_HOME: '/Users/test/.codex' });

  const proxied = buildCodexEnv({
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://127.0.0.1:64720',
    CODEX_PROXY: 'http://127.0.0.1:7890',
  });
  assert.equal(proxied.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(proxied.ALL_PROXY, 'http://127.0.0.1:7890');
  assert.equal(proxied.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(proxied.CODEX_PROXY, undefined);
  assert.throws(
    () => buildCodexEnv({ CODEX_PROXY: 'http://127.0.0.1:47822' }),
    /refuses pxpipe proxy port/,
  );

  const args = buildCodexArgs({
    model: 'gpt-6-astra',
    reasoningEffort: 'medium',
    workDir: '/tmp/work',
    lastMessagePath: '/tmp/work/last.txt',
    imagePaths: ['/tmp/work/eval-img-1.png', '/tmp/work/eval-img-2.png'],
  });
  assert(args.includes('--ignore-user-config'));
  assert(args.includes('--ephemeral'));
  assert(args.includes('--json'));
  assert(args.includes('--effort'));
  assert.equal(args[args.indexOf('--effort') + 1], 'medium');
  assert.deepEqual(args.filter((a) => a === '-i').length, 2);
  assert.equal(args[args.length - 1], '-');

  const usage = codexUsageToResponses({
    input_tokens: 18500,
    cached_input_tokens: 4200,
    output_tokens: 610,
    reasoning_output_tokens: 450,
  });
  assert.deepEqual(normalizedUsage(usage, 'responses'), {
    inputTokens: 18500,
    outputTokens: 610,
    reasoningTokens: 450,
    cachedTokens: 4200,
    cacheWriteTokens: 0,
  });

  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '  ANSWER: 42  ' } }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 90, reasoning_output_tokens: 60 },
    }),
  ].join('\n');
  const parsed = parseCodexOutput(jsonl);
  assert.equal(parsed.text, 'ANSWER: 42');
  assert.equal(parsed.usage.input_tokens, 1200);
  assert.equal(parsed.usage.input_tokens_details.cached_tokens, 300);
  assert.equal(parsed.usage.output_tokens_details.reasoning_tokens, 60);

  assert.throws(
    () => parseCodexOutput(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } })),
    /codex CLI error: rate limit/,
  );

  const oldCli = process.env.CODEX_CLI;
  const oldEff = process.env.CODEX_EFFORT;
  const oldReas = process.env.QUALITY_REASONING;
  try {
    process.env.CODEX_CLI = '1';
    delete process.env.CODEX_EFFORT;
    delete process.env.QUALITY_REASONING;
    assert.deepEqual(inferenceSettings('gpt-6-astra'), { family: 'responses', reasoning: 'low' });
    process.env.CODEX_EFFORT = 'medium';
    assert.deepEqual(inferenceSettings('gpt-6-astra'), { family: 'responses', reasoning: 'medium' });
    process.env.QUALITY_REASONING = 'high';
    assert.deepEqual(inferenceSettings('gpt-6-astra'), { family: 'responses', reasoning: 'high' });
  } finally {
    if (oldCli === undefined) delete process.env.CODEX_CLI; else process.env.CODEX_CLI = oldCli;
    if (oldEff === undefined) delete process.env.CODEX_EFFORT; else process.env.CODEX_EFFORT = oldEff;
    if (oldReas === undefined) delete process.env.QUALITY_REASONING; else process.env.QUALITY_REASONING = oldReas;
  }
});
