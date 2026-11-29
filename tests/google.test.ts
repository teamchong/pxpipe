/**
 * Unit tests for the Google AI Studio / Gemini API transformer.
 */

import { describe, expect, it } from 'vitest';
import {
  clearGoogleSealedEpochCache,
  transformGoogleGenerateContent,
  parseGoogleModelFromPath,
  normalizeGoogleTurnRoles,
} from '../src/core/google.js';
import { clearFactSheetCache } from '../src/core/factsheet.js';
import { geminiVisionTokens } from '../src/core/gemini-model-profiles.js';
import { clearRenderCache, renderCacheStats } from '../src/core/render.js';
describe('parseGoogleModelFromPath', () => {
  it('extracts model name from Google AI Studio URL path', () => {
    expect(parseGoogleModelFromPath('/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent')).toBe('gemini-3.6-flash');
    expect(parseGoogleModelFromPath('/google-ai-studio/v1/models/gemini-3.6-flash:streamGenerateContent')).toBe('gemini-3.6-flash');
    expect(parseGoogleModelFromPath('/v1beta/models/gemini-3.6-flash:streamGenerateContent')).toBeNull();
    expect(parseGoogleModelFromPath('/foo/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent')).toBeNull();
    expect(parseGoogleModelFromPath('/google-ai-studio/v1beta/models/gemini-3.6-flash:countTokens')).toBeNull();
    expect(parseGoogleModelFromPath('/v1/messages')).toBeNull();
  });
});

describe('transformGoogleGenerateContent', () => {
  it('passes non-Gemini models through unchanged as unsupported_model', async () => {
    const raw = JSON.stringify({
      systemInstruction: { parts: [{ text: 'System instruction. '.repeat(300) }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
    for (const nonGeminiModel of ['gemma-2-9b', 'text-embedding-004', 'imagen-3.0']) {
      const result = await transformGoogleGenerateContent(
        new TextEncoder().encode(raw),
        nonGeminiModel,
        { compress: true },
      );

      expect(new TextDecoder().decode(result.body)).toBe(raw);
      expect(result.info.compressed).toBe(false);
      expect(result.info.reason).toBe('unsupported_model');
    }
  });

  it('compresses forward-compatible Gemini models (gemini-4, gemini-5, gemini-pro)', async () => {
    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'System instruction text for testing Google transformer. '.repeat(300) }],
      },
      contents: [{ role: 'user', parts: [{ text: 'User question' }] }],
    };
    const bodyBytes = new TextEncoder().encode(JSON.stringify(sampleBody));
    for (const model of ['gemini-4-flash', 'gemini-5-pro', 'gemini-pro']) {
      const result = await transformGoogleGenerateContent(bodyBytes, model, { compress: true });
      expect(result.info.compressed).toBe(true);
      expect(result.info.imageCount).toBeGreaterThan(0);
      expect(result.info.imageTokens).toBe(result.info.imageDims?.reduce(
        (sum, image) => sum + geminiVisionTokens(model, image.width, image.height),
        0,
      ));
    }
  });

  it('compresses system instruction for gemini-3.7-flash when above profitability threshold', async () => {
    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'System instruction text for testing Google transformer. '.repeat(300) }],
      },
      contents: [{ role: 'user', parts: [{ text: 'User question' }] }],
    };
    const bodyBytes = new TextEncoder().encode(JSON.stringify(sampleBody));
    const result = await transformGoogleGenerateContent(bodyBytes, 'gemini-3.7-flash', { compress: true });

    expect(result.info.compressed).toBe(true);
    expect(result.info.imageCount).toBeGreaterThan(0);
    expect(result.info.imageTokens).toBe(result.info.imageDims?.reduce(
      (sum, image) => sum + geminiVisionTokens('gemini-3.7-flash', image.width, image.height),
      0,
    ));
  });

  it('compresses system instruction when above profitability threshold', async () => {
    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'System instruction text for testing Google transformer. '.repeat(300) }],
      },
      contents: [{ role: 'user', parts: [{ text: 'User question' }] }],
    };
    const bodyBytes = new TextEncoder().encode(JSON.stringify(sampleBody));
    const result = await transformGoogleGenerateContent(bodyBytes, 'gemini-3.6-flash', { compress: true });

    expect(result.info.compressed).toBe(true);
    expect(result.info.imageCount).toBeGreaterThan(0);
    expect(result.info.imageTokens).toBe(result.info.imageDims?.reduce(
      (sum, image) => sum + geminiVisionTokens('gemini-3.6-flash', image.width, image.height),
      0,
    ));
    expect(result.info.baselineImagedTokens).toBeGreaterThan(1078);
    expect(result.info.nativeInjectedTokens).toBeGreaterThan(0);
    expect(result.info.imagePngs).toHaveLength(result.info.imageCount);
    expect(result.info.imageDims).toHaveLength(result.info.imageCount);
    expect(result.info.imageSourceTexts).toHaveLength(result.info.imageCount);
    expect(result.info.firstImagePng).toBe(result.info.imagePngs?.[0]);

    const outReq = JSON.parse(new TextDecoder().decode(result.body));
    expect(outReq.systemInstruction.parts[0].text).toContain('same authority and priority');
    expect(outReq.contents[0].parts[0].inlineData).toBeDefined();
    expect(outReq.contents[0].parts[0].inlineData.mimeType).toBe('image/png');
  });

  it('keeps a short system instruction as text', async () => {
    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'Short system prompt.' }],
      },
      contents: [{ role: 'user', parts: [{ text: 'User question' }] }],
    };
    const bodyBytes = new TextEncoder().encode(JSON.stringify(sampleBody));
    const result = await transformGoogleGenerateContent(bodyBytes, 'gemini-3.6-flash', { compress: true });

    expect(result.info.compressed).toBe(false);
    expect(result.info.reason).toBe('not_profitable');
    expect(result.info.gateEval?.profitable).toBe(false);
    expect(new TextDecoder().decode(result.body)).toBe(JSON.stringify(sampleBody));
  });

  it('moves Gemini tool descriptions and schema annotations into the static image', async () => {
    const description = 'Read files with detailed operational guidance. '.repeat(180);
    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'You are a coding agent. '.repeat(120) }],
      },
      tools: [{
        functionDeclarations: [{
          name: 'read',
          description,
          parameters: {
            type: 'object',
            properties: {
              filePath: { type: 'string', description: 'Absolute file path to read.' },
            },
            required: ['filePath'],
          },
        }],
      }],
      contents: [{ role: 'user', parts: [{ text: 'Read the repository.' }] }],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true },
    );

    expect(result.info.compressed).toBe(true);
    expect(result.info.toolDocsChars).toBeGreaterThan(description.length);
    expect(result.info.imageSourceText).toContain('## Tool: read');
    expect(result.info.imageSourceText).toContain('Absolute file path to read.');
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const tool = out.tools[0].functionDeclarations[0];
    expect(tool.description).toContain('## Tool: read');
    expect(tool.description).not.toContain(description.slice(0, 100));
    expect(tool.parameters.properties.filePath.description).toBeUndefined();
    expect(tool.parameters.required).toEqual(['filePath']);
  });

  it('collapses old closed Gemini tool history while keeping the live request and recent tail native', async () => {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'LIVE TASK: inspect this repository carefully.' }] },
    ];
    for (let i = 0; i < 24; i++) {
      contents.push({
        role: 'model',
        parts: [{ functionCall: { name: 'read', args: { filePath: `/tmp/file-${i}.ts` } } }],
      });
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: 'read',
            response: { name: 'read', content: `result-${i} `.repeat(180) },
          },
        }],
      });
    }
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(300) }] },
      contents,
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.compressed).toBe(true);
    expect(result.info.historyReason).toBe('collapsed');
    expect(result.info.collapsedImages ?? 0).toBeGreaterThan(0);
    expect(result.info.imageCount).toBeGreaterThan(1);
    expect(result.info.baselineImagedTokens ?? 0).toBeGreaterThan(result.info.imageTokens ?? 0);
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const serialized = JSON.stringify(out.contents);
    expect(serialized).toContain('LIVE TASK: inspect this repository carefully.');
    expect(serialized).toContain('Earlier turns in image(s)');
    expect(serialized).toContain('Exact rendered identifiers');
    expect(serialized).toContain('result-23');
    expect(serialized).not.toContain('result-0 result-0 result-0');
    expect(result.info.collapsedImages ?? 0).toBeLessThanOrEqual(72);
    const firstNativeIndex = 1 + (result.info.collapsedTurns ?? 0);
    const firstNativeResponse = contents.slice(firstNativeIndex).find((content) => {
      const parts = content.parts as Array<Record<string, unknown>> | undefined;
      return parts?.some((part) => part.functionResponse !== undefined);
    });
    const firstNativeText = JSON.stringify(firstNativeResponse);
    expect(serialized).toContain(firstNativeText.match(/result-\d+/)?.[0]);
  });

  it('preserves full tools when history compresses but the static slab does not', async () => {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'Inspect the repository.' }] },
    ];
    for (let i = 0; i < 24; i++) {
      contents.push({
        role: 'model',
        parts: [{ functionCall: { name: 'read', args: { filePath: `/tmp/file-${i}.ts` } } }],
      });
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name: 'read', response: { content: `result-${i} `.repeat(180) } } }],
      });
    }
    const description = 'Read a file exactly as documented.';
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent.' }] },
      tools: [{ functionDeclarations: [{
        name: 'read',
        description,
        parameters: {
          type: 'object',
          properties: { filePath: { type: 'string', description: 'Absolute path.' } },
          required: ['filePath'],
        },
      }] }],
      contents,
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.historyReason).toBe('collapsed');
    expect(result.info.bucketChars?.static_slab).toBeUndefined();
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const tool = out.tools[0].functionDeclarations[0];
    expect(tool.description).toBe(description);
    expect(tool.parameters.properties.filePath.description).toBe('Absolute path.');
    expect(out.systemInstruction.parts[0].text).toBe('You are a coding agent.');
  });

  it('collapses completed parallel Gemini function-call rounds', async () => {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'LIVE TASK: inspect files in parallel.' }] },
    ];
    for (let i = 0; i < 12; i++) {
      contents.push({
        role: 'model',
        parts: [
          { functionCall: { name: `read_left_${i}`, args: { filePath: `/tmp/left-${i}.ts` } } },
          { functionCall: { name: `read_right_${i}`, args: { filePath: `/tmp/right-${i}.ts` } } },
        ],
      });
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: `read_right_${i}`,
              response: { content: `right-result-${i} `.repeat(220) },
            },
          },
          {
            functionResponse: {
              name: `read_left_${i}`,
              response: { content: `left-result-${i} `.repeat(220) },
            },
          },
        ],
      });
    }
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(300) }] },
      contents,
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.historyReason).toBe('collapsed');
    expect(result.info.collapsedTurns ?? 0).toBeGreaterThanOrEqual(10);
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const serialized = JSON.stringify(out.contents);
    expect(serialized).toContain('LIVE TASK: inspect files in parallel.');
    expect(serialized).toContain('Earlier turns in image(s)');
    expect(serialized).not.toContain('left-result-0 left-result-0');
    expect(serialized).not.toContain('right-result-0 right-result-0');
    expect(serialized).toContain('left-result-11');
    expect(serialized).toContain('right-result-11');
  });

  it('compresses a large completed Gemini function response in place', async () => {
    const longResult = Array.from(
      { length: 1200 },
      (_, i) => `src/file-${i}.ts:${i + 1}: exported value ${i}`,
    ).join('\n');
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(300) }] },
      contents: [
        { role: 'user', parts: [{ text: 'Inspect the output.' }] },
        { role: 'model', parts: [{ functionCall: { name: 'search', args: { pattern: 'export' } } }] },
        {
          role: 'user',
          parts: [{
            functionResponse: {
              name: 'search',
              response: { name: 'search', content: longResult },
            },
          }],
        },
      ],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true, collapseHistory: false },
    );

    expect(result.info.toolResultImgs ?? 0).toBeGreaterThan(0);
    expect(result.info.imageCount).toBeGreaterThan(1);
    const toolResultChars = (result.info.bucketChars?.tool_result_log ?? 0)
      + (result.info.bucketChars?.tool_result_prose ?? 0)
      + (result.info.bucketChars?.tool_result_json ?? 0);
    expect(toolResultChars).toBe(longResult.length);
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const response = out.contents[2].parts[0].functionResponse;
    expect(response.response.content).toContain('rendered in the attached image');
    expect(response.parts[0].inlineData.mimeType).toBe('image/png');
    expect(JSON.stringify(out)).not.toContain('src/file-1199.ts:1200');
  });

  it('collapses closed history with thought signatures while preserving tail signatures', async () => {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'Initial prompt for task.' }] },
    ];
    for (let i = 0; i < 20; i++) {
      contents.push({
        role: 'model',
        parts: [{
          functionCall: { name: 'read', args: { filePath: `/tmp/file-${i}.ts` } },
          thoughtSignature: `sig-${i}`,
        }],
      });
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: 'read',
            response: { content: `result-${i} `.repeat(180) },
          },
        }],
      });
    }
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(300) }] },
      contents,
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.historyReason).toBe('collapsed');
    expect(result.info.collapsedImages ?? 0).toBeGreaterThan(0);
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const serialized = JSON.stringify(out.contents);
    expect(serialized).toContain('Earlier turns in image(s)');
    expect(serialized).toContain('sig-19');
  });

  it('keeps unsigned parallel function calls unsigned', async () => {
    const sampleBody = {
      contents: [
        { role: 'user', parts: [{ text: 'Run tools' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'tool_a', args: { cmd: 'ls' } },
              thoughtSignature: 'shared_turn_signature',
            },
            {
              functionCall: { name: 'tool_b', args: { cmd: 'pwd' } },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'tool_a', response: { output: 'a' } } },
            { functionResponse: { name: 'tool_b', response: { output: 'b' } } },
          ],
        },
      ],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: false },
    );

    const out = JSON.parse(new TextDecoder().decode(result.body));
    expect(out.contents[1].parts[0].thoughtSignature).toBe('shared_turn_signature');
    expect(out.contents[1].parts[1].thoughtSignature).toBeUndefined();
    expect(out.contents[1].parts[1].functionCall.thoughtSignature).toBeUndefined();
    expect(out.contents[1].parts[1].functionCall.thought_signature).toBeUndefined();
  });

  it('relocates only a functionCall part own nested thought signature', async () => {
    const sampleBody = {
      contents: [
        { role: 'user', parts: [{ text: 'Run complex task' }] },
        {
          role: 'model',
          parts: [
            {
              thought: true,
              text: 'Planning steps...',
              thought_signature: 'sig_from_thought_block',
            },
            {
              functionCall: { name: 'read_file', args: { path: 'foo.ts' } },
            },
            {
              functionCall: { name: 'default_api:task', args: { task_id: '123' }, thought_signature: 'nested_sig' },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'read_file', response: { content: 'ok' } } },
            { functionResponse: { name: 'default_api:task', response: { result: 'done' } } },
          ],
        },
      ],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: false },
    );

    const out = JSON.parse(new TextDecoder().decode(result.body));
    const modelTurn = out.contents[1];
    expect(modelTurn.parts[1].thoughtSignature).toBeUndefined();
    expect(modelTurn.parts[1].functionCall.thought_signature).toBeUndefined();
    expect(modelTurn.parts[1].functionCall.thoughtSignature).toBeUndefined();
    expect(modelTurn.parts[2].thoughtSignature).toBe('nested_sig');
    expect(modelTurn.parts[2].functionCall.thought_signature).toBeUndefined();
    expect(modelTurn.parts[2].functionCall.thoughtSignature).toBeUndefined();
  });

  it('removes legacy aliases when a canonical thought signature is present', async () => {
    const sampleBody = {
      contents: [
        { role: 'user', parts: [{ text: 'Run tool' }] },
        {
          role: 'model',
          parts: [{
            functionCall: { name: 'read_file', args: { path: 'foo.ts' } },
            thoughtSignature: 'canonical_sig',
            thought_signature: 'legacy_sig',
            signature: 'older_sig',
          }],
        },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'ok' } } }] },
      ],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-3.6-flash',
      { compress: false },
    );

    const out = JSON.parse(new TextDecoder().decode(result.body));
    expect(out.contents[1].parts[0].thoughtSignature).toBe('canonical_sig');
    expect(out.contents[1].parts[0].thought_signature).toBeUndefined();
    expect(out.contents[1].parts[0].signature).toBeUndefined();
  });

  it.each([
    'null',
    '[]',
    '42',
    JSON.stringify({ systemInstruction: { parts: 'bad' } }),
    JSON.stringify({ systemInstruction: { parts: [null] } }),
    // A null element inside a contents turn's parts must not throw in
    // planGoogleHistory's user-turn scan — it passes through like any other
    // malformed shape rather than 502-ing the request.
    JSON.stringify({ contents: [{ role: 'user', parts: [null] }] }),
    JSON.stringify({ systemInstruction: { parts: [{ text: 'x'.repeat(10000) }] }, contents: 'bad' }),
  ])('passes unsupported request shape through unchanged: %s', async (raw) => {
    const bytes = new TextEncoder().encode(raw);
    const result = await transformGoogleGenerateContent(bytes, 'gemini-3.6-flash', { compress: true });
    expect(new TextDecoder().decode(result.body)).toBe(raw);
    expect(result.info.compressed).toBe(false);
  });

  it('packs long Gemini 4 sessions into full pages and drops historical thought blocks', async () => {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'LIVE TASK: complete the multi-hundred-turn refactor.' }] },
    ];
    for (let i = 0; i < 150; i++) {
      contents.push({
        role: 'model',
        parts: [
          { thought: true, text: `internal reasoning trace ${i} `.repeat(40), thoughtSignature: `thought-sig-${i}` },
          { functionCall: { name: 'bash', args: { command: `echo step-${i}` } }, thoughtSignature: `call-sig-${i}` },
        ],
      });
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: 'bash',
            response: { output: `step-output-${i} `.repeat(60) },
          },
        }],
      });
    }
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(250) }] },
      contents,
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-4-argon',
      { compress: true },
    );

    expect(result.info.compressed).toBe(true);
    expect(result.info.historyReason).toBe('collapsed');
    // 5 sealed full-height pages (260 turns; used to stall at 191 turns / 32 images),
    // while the trailing <1-page partial bucket (36 turns) stays native for prefix-cache stability.
    expect(result.info.collapsedTurns).toBe(260);
    expect(result.info.collapsedImages).toBe(5);
    expect((result.info.collapsedDims ?? []).every((d) => d.height === 728)).toBe(true);
    expect(result.info.imagePixels ?? 0).toBeGreaterThan(0);
    expect(result.info.historyImageSha).toMatch(/^[0-9a-f]{8}$/);
    expect((result.info.imageSources ?? []).join('\n')).not.toContain('internal reasoning trace 0');
  });

  it('compresses large omp-shaped functionResponse.response.output payloads in the active tail', async () => {
    const longOutput = Array.from(
      { length: 900 },
      (_, i) => `src/module-${i}.ts:${i + 1}: match ${i}`,
    ).join('\n');
    const sampleBody = {
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(250) }] },
      contents: [
        { role: 'user', parts: [{ text: 'Run grep.' }] },
        { role: 'model', parts: [{ functionCall: { name: 'grep', args: { pattern: 'match' } } }] },
        {
          role: 'user',
          parts: [{
            functionResponse: {
              name: 'grep',
              response: { output: longOutput },
            },
          }],
        },
      ],
    };
    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-4-argon',
      { compress: true, collapseHistory: false },
    );

    expect(result.info.toolResultImgs ?? 0).toBeGreaterThan(0);
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const response = out.contents[2].parts[0].functionResponse;
    expect(response.response.output).toContain('rendered in the attached image');
    expect(response.parts[0].inlineData.mimeType).toBe('image/png');
  });

  it('pins the active multi-turn user prompt and mid-work interjection as native text when tool rounds collapse past keepTail', async () => {
    const contents: Array<Record<string, unknown>> = [
      {
        role: 'user',
        parts: [
          {
            text: '<system-reminder>Today: 2026-10-31</system-reminder>\nOld initial task: build the playground UI.',
          },
        ],
      },
      {
        role: 'model',
        parts: [{ text: 'Built the playground UI and verified tests.' }],
      },
      {
        role: 'user',
        parts: [
          {
            text: '<system-notice>\nxd:// device inventory changed.\n</system-notice>',
          },
          {
            text: 'Can you help me organize the architecture of forge into a diagram?',
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'read',
              args: { path: '/repo/ci-forge/README.md' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read',
              response: { output: 'ci-forge architecture '.repeat(120) },
            },
          },
          {
            text: '<system-notice>User interjection during work:\nby forge i mean ../cf-forge ../ci-forge etc\n[User interjection supersedes conflicting prior instructions.]</system-notice>',
          },
        ],
      },
    ];

    for (let i = 0; i < 14; i++) {
      contents.push({
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'read',
              args: { path: `/repo/pkg-${i}/README.md` },
            },
          },
        ],
      });
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read',
              response: { output: `pkg-${i} details `.repeat(160) },
            },
          },
        ],
      });
    }

    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'You are a coding agent. '.repeat(250) }],
      },
      contents,
    };

    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-4-argon',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.compressed).toBe(true);
    expect(result.info.historyReason).toBe('collapsed');
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const serialized = JSON.stringify(out.contents);

    // Both the parent user question and the mid-work interjection must survive as native text outside the PNGs
    expect(serialized).toContain('CURRENT USER REQUEST (live; kept as text by pxpipe');
    expect(serialized).toContain(
      'Can you help me organize the architecture of forge into a diagram?',
    );
    expect(serialized).toContain('by forge i mean ../cf-forge ../ci-forge etc');
    expect(serialized).toContain('Answer THAT request.');
    // Superseded earlier user turn is listed as prior context only
    expect(serialized).toContain(
      'Earlier user turns in this session (prior context only - superseded by later turns)',
    );
    expect(serialized).toContain('Old initial task: build the playground UI.');
    // Device inventory notice is stripped from pinned user text
    expect(serialized).not.toContain('device inventory changed');
  });

  it('emits a live-request recency guard when earlier user turns collapse but the active user turn stays in keepTail', async () => {
    const contents: Array<Record<string, unknown>> = [
      {
        role: 'user',
        parts: [{ text: 'First task: inspect old module.' }],
      },
    ];
    for (let i = 0; i < 12; i++) {
      contents.push({
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'read',
              args: { path: `/tmp/old-${i}.ts` },
            },
          },
        ],
      });
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read',
              response: { output: `old-${i} content `.repeat(160) },
            },
          },
        ],
      });
    }
    contents.push({
      role: 'model',
      parts: [{ text: 'Finished inspecting old module.' }],
    });
    contents.push({
      role: 'user',
      parts: [{ text: 'Second task: now explain the new module.' }],
    });

    const sampleBody = {
      systemInstruction: {
        parts: [{ text: 'You are a coding agent. '.repeat(250) }],
      },
      contents,
    };

    const result = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(sampleBody)),
      'gemini-4-argon',
      { compress: true, compressToolResults: false },
    );

    expect(result.info.compressed).toBe(true);
    expect(result.info.historyReason).toBe('collapsed');
    const out = JSON.parse(new TextDecoder().decode(result.body));
    const serialized = JSON.stringify(out.contents);

    expect(serialized).toContain(
      'Earlier user turns in this session (prior context only - superseded by later turns)',
    );
    expect(serialized).toContain('First task: inspect old module.');
    expect(serialized).toContain('The live current request is in the user message(s) that follow');
    expect(serialized).toContain('Second task: now explain the new module.');
  });

  it('keeps contents[0] byte-identical between chunk seals, append-only across seals, and hits render_cache', async () => {
    clearRenderCache();
    clearFactSheetCache();
    clearGoogleSealedEpochCache();
    const buildSession = (pairs: number) => {
      const contents: Array<Record<string, unknown>> = [
        { role: 'user', parts: [{ text: 'LIVE TASK: maintain byte-stable prefix across turns.' }] },
      ];
      for (let i = 0; i < pairs; i++) {
        contents.push({
          role: 'model',
          parts: [{ functionCall: { name: 'bash', args: { command: `echo run-${i}` } } }],
        });
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name: 'bash', response: { output: `run-output-${i} token_${i} `.repeat(95) } } }],
        });
      }
      return {
        systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(250) }] },
        contents,
      };
    };

    // 18 pairs (~38k chars) seals Page 0 while leaving an unsealed trailing remainder.
    const r1 = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(buildSession(18))),
      'gemini-4-neon-high',
      { compress: true, compressToolResults: false },
    );
    const statsAfterR1 = renderCacheStats();
    // 19 pairs adds 1 tool round without crossing Page 1's seal threshold.
    const r2 = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(buildSession(19))),
      'gemini-4-neon-high',
      { compress: true, compressToolResults: false },
    );
    const statsAfterR2 = renderCacheStats();
    // 32 pairs seals Page 1 after Page 0.
    const r3 = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(buildSession(32))),
      'gemini-4-neon-high',
      { compress: true, compressToolResults: false },
    );
    const statsAfterR3 = renderCacheStats();

    expect(r1.info.historyReason).toBe('collapsed');
    expect(r2.info.historyReason).toBe('collapsed');
    expect(r3.info.historyReason).toBe('collapsed');
    // Between seals: exact same sealed boundary, SHA, byte-identical prefix, and zero render_cache misses.
    expect(r2.info.collapsedTurns).toBe(r1.info.collapsedTurns);
    expect(r2.info.historyImageSha).toBe(r1.info.historyImageSha);
    expect(r1.info.imagePixels ?? 0).toBeGreaterThan(0);
    expect(statsAfterR2.misses).toBe(statsAfterR1.misses);
    expect(statsAfterR2.hits).toBeGreaterThan(statsAfterR1.hits);
    const out1 = JSON.parse(new TextDecoder().decode(r1.body));
    const out2 = JSON.parse(new TextDecoder().decode(r2.body));
    const out3 = JSON.parse(new TextDecoder().decode(r3.body));
    expect(out2.contents[0]).toEqual(out1.contents[0]);
    expect(out2.contents.slice(0, out1.contents.length)).toEqual(out1.contents);

    // Across a page seal: Page 1 appends after Page 0 without mutating any earlier PNGs.
    expect(r3.info.collapsedTurns).toBeGreaterThan(r1.info.collapsedTurns!);
    expect(r3.info.collapsedImages).toBeGreaterThan(r1.info.collapsedImages!);
    const imgs1 = (out1.contents[0].parts as Array<{ inlineData?: { data: string } }>)
      .filter((p) => p.inlineData)
      .map((p) => p.inlineData!.data);
    const imgs3 = (out3.contents[0].parts as Array<{ inlineData?: { data: string } }>)
      .filter((p) => p.inlineData)
      .map((p) => p.inlineData!.data);
    expect(imgs3.length).toBeGreaterThan(imgs1.length);
    expect(imgs3.slice(0, imgs1.length)).toEqual(imgs1);
    expect(statsAfterR3.misses).toBe(statsAfterR2.misses + (imgs3.length - imgs1.length));
    expect(statsAfterR3.hits).toBeGreaterThan(statsAfterR2.hits);
  });

  it('does not reseal history every turn when each tool result fills a page', async () => {
    clearGoogleSealedEpochCache();
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: 'LIVE TASK: read large files one at a time.' }] },
    ];
    const seals: number[] = [];
    let previous = 0;
    let previousImages: string[] = [];
    for (let i = 0; i < 24; i++) {
      const output = Array.from({ length: 500 }, (_, j) => `file_${i} line_${j} const value = ${i * j};`).join('\n');
      contents.push(
        { role: 'model', parts: [{ functionCall: { name: 'view_file', args: { path: `f${i}.ts` } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'view_file', response: { output } } }] },
      );
      const result = await transformGoogleGenerateContent(
        new TextEncoder().encode(JSON.stringify({ contents })),
        'gemini-4-neon-high',
        { compress: true, compressToolResults: false },
      );
      const collapsed = result.info.collapsedTurns ?? 0;
      if (collapsed === previous) continue;
      const parts = JSON.parse(new TextDecoder().decode(result.body)).contents[0].parts as Array<{
        inlineData?: { data: string };
      }>;
      const images = parts.flatMap((p) => (p.inlineData ? [p.inlineData.data] : []));
      // The first collapse may be provisional; every later seal must only append pages.
      if (seals.length > 1) expect(images.slice(0, previousImages.length)).toEqual(previousImages);
      seals.push(collapsed);
      previous = collapsed;
      previousImages = images;
    }

    expect(seals.length).toBeGreaterThanOrEqual(3);
    // After the provisional first collapse, each seal absorbs at least 8 more units.
    for (let i = 2; i < seals.length; i++) expect(seals[i]! - seals[i - 1]!).toBeGreaterThanOrEqual(8);
  });

  it('invalidates memoized sealed epochs when an earlier turn mutates mid-history', async () => {
    clearRenderCache();
    clearFactSheetCache();
    clearGoogleSealedEpochCache();
    const sys = { parts: [{ text: 'You are a coding agent. '.repeat(250) }] };
    const makeTurns = (mutatedMarker: string) => {
      const turns: Array<Record<string, unknown>> = [
        { role: 'user', parts: [{ text: 'LIVE TASK: verify epoch witness invalidation.' }] },
      ];
      for (let i = 0; i < 120; i++) {
        const marker = i === 42 ? mutatedMarker : `orig-${i}`;
        turns.push({
          role: 'model',
          parts: [{ functionCall: { name: 'bash', args: { command: `run-${marker}` } }, thoughtSignature: `cs-${i}` }],
        });
        turns.push({
          role: 'user',
          parts: [{ functionResponse: { name: 'bash', response: { output: `${marker} `.repeat(60) } } }],
        });
      }
      return turns;
    };

    const origBytes = new TextEncoder().encode(
      JSON.stringify({ systemInstruction: sys, contents: makeTurns('ALPHA_9001') }),
    );
    await transformGoogleGenerateContent(origBytes, 'gemini-4-argon', { compress: true });

    // Mutate round 42 inside an already-sealed page while keeping sealedEpochCache warm.
    const mutatedBytes = new TextEncoder().encode(
      JSON.stringify({ systemInstruction: sys, contents: makeTurns('OMEGA_7777') }),
    );
    const warmMutated = await transformGoogleGenerateContent(mutatedBytes, 'gemini-4-argon', { compress: true });

    // Cold reference run with all caches wiped must produce byte-identical output.
    clearRenderCache();
    clearFactSheetCache();
    clearGoogleSealedEpochCache();
    const coldMutated = await transformGoogleGenerateContent(mutatedBytes, 'gemini-4-argon', { compress: true });
    expect(new TextDecoder().decode(warmMutated.body)).toBe(new TextDecoder().decode(coldMutated.body));
    expect(new TextDecoder().decode(warmMutated.body)).toContain('OMEGA_7777');
    expect(new TextDecoder().decode(warmMutated.body)).not.toContain('ALPHA_9001');
  });

  it('populates stable systemSha8 and firstUserSha8 across turns for session grouping', async () => {
    const sys = { parts: [{ text: 'You are a coding agent. '.repeat(250) }] };
    const turn1 = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify({
        systemInstruction: sys,
        contents: [
          {
            role: 'user',
            parts: [{ text: '<system-reminder>t=1</system-reminder>\nInspect the proxy cache.' }],
          },
        ],
      })),
      'gemini-4-neon-high',
      { compress: true },
    );
    const turn2 = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify({
        systemInstruction: sys,
        contents: [
          {
            role: 'user',
            parts: [{ text: '<system-reminder>t=2</system-reminder>\nInspect the proxy cache.' }],
          },
          { role: 'model', parts: [{ text: 'Checked src/core/proxy.ts.' }] },
          { role: 'user', parts: [{ text: 'Now check src/core/google.ts.' }] },
        ],
      })),
      'gemini-4-neon-high',
      { compress: true },
    );

    expect(turn1.info.systemSha8).toMatch(/^[0-9a-f]{8}$/);
    expect(turn1.info.firstUserSha8).toMatch(/^[0-9a-f]{8}$/);
    expect(turn2.info.systemSha8).toBe(turn1.info.systemSha8);
    expect(turn2.info.firstUserSha8).toBe(turn1.info.firstUserSha8);
  });
  it('keeps file-read tool results as verbatim text in the live tail while still compressing other tools', async () => {
    const fileBody = Array.from(
      { length: 250 },
      (_, i) => `const line_${i} = 'exact_whitespace_${i}'; // col=${i}`,
    ).join('\n');
    const makeReq = (toolName: string) => ({
      systemInstruction: { parts: [{ text: 'You are a coding agent. '.repeat(250) }] },
      contents: [
        { role: 'user', parts: [{ text: 'Edit this file.' }] },
        { role: 'model', parts: [{ functionCall: { name: toolName, args: { path: 'src/app.ts' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: toolName, response: { content: fileBody } } }] },
      ],
    });
    for (const toolName of ['read_file', 'read', 'view_file', 'file_read', 'get_file_contents', 'default_api:read_file']) {
      const res = await transformGoogleGenerateContent(
        new TextEncoder().encode(JSON.stringify(makeReq(toolName))),
        'gemini-4-neon-high',
        { compress: true, collapseHistory: false },
      );
      expect(res.info.toolResultImgs ?? 0).toBe(0);
      const out = JSON.parse(new TextDecoder().decode(res.body));
      const resp = out.contents[2].parts[0].functionResponse;
      expect(resp.response.content).toBe(fileBody);
      expect(resp.parts).toBeUndefined();
    }
    // Non-read bulky tools (grep, bash) still compress into PNGs
    const grepRes = await transformGoogleGenerateContent(
      new TextEncoder().encode(JSON.stringify(makeReq('grep'))),
      'gemini-4-neon-high',
      { compress: true, collapseHistory: false },
    );
    expect(grepRes.info.toolResultImgs ?? 0).toBeGreaterThan(0);
  });

  describe('normalizeGoogleTurnRoles', () => {
    it('appends a user turn if the last turn is model', () => {
      const turns = [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'world' }] },
      ];
      const normalized = normalizeGoogleTurnRoles(turns);
      expect(normalized).toHaveLength(3);
      expect(normalized[0]?.role).toBe('user');
      expect(normalized[1]?.role).toBe('model');
      expect(normalized[2]?.role).toBe('user');
      expect(normalized[2]?.parts).toEqual([{ text: ' ' }]);
    });

    it('prepends a user turn if the first turn is model', () => {
      const turns = [
        { role: 'model', parts: [{ text: 'world' }] },
        { role: 'user', parts: [{ text: 'hello' }] },
      ];
      const normalized = normalizeGoogleTurnRoles(turns);
      expect(normalized).toHaveLength(3);
      expect(normalized[0]?.role).toBe('user');
      expect(normalized[0]?.parts).toEqual([{ text: ' ' }]);
      expect(normalized[1]?.role).toBe('model');
      expect(normalized[2]?.role).toBe('user');
    });

    it('merges adjacent turns with the same role', () => {
      const turns = [
        { role: 'user', parts: [{ text: 'part 1' }] },
        { role: 'user', parts: [{ text: 'part 2' }] },
        { role: 'model', parts: [{ text: 'answer' }] },
        { role: 'user', parts: [{ text: 'part 3' }] },
      ];
      const normalized = normalizeGoogleTurnRoles(turns);
      expect(normalized).toHaveLength(3);
      expect(normalized[0]?.role).toBe('user');
      expect(normalized[0]?.parts).toEqual([{ text: 'part 1' }, { text: 'part 2' }]);
      expect(normalized[1]?.role).toBe('model');
      expect(normalized[2]?.role).toBe('user');
    });
  });
});
