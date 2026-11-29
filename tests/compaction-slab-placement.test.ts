/**
 * Regression tests for static slab placement and history collapse around
 * Anthropic server-side compaction blocks and leading tool_result blocks.
 *
 * Anthropic enforces two invariants on /v1/messages:
 * 1. Every tool_use block in an assistant turn must be immediately followed by
 *    matching tool_result blocks at the start of the next user turn -- any image
 *    or text block prepended ahead of them triggers HTTP 400 invalid_request_error.
 * 2. When a compaction block is present in messages[], Anthropic drops every
 *    content block prior to the last compaction block, so placing the imaged
 *    system slab into an earlier user message loses the system prompt.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { ContentBlock, Message, MessagesRequest } from '../src/core/types.js';
import {
  findSlabUserIndex,
  lastCompactionMessageIndex,
  transformRequest,
} from '../src/core/transform.js';
import { resetSessionState } from '../src/core/session-state.js';

const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));
const dec = (b: Uint8Array): MessagesRequest => JSON.parse(new TextDecoder().decode(b)) as MessagesRequest;

function bigSystem(lines = 450): string {
  const out: string[] = ['# Engineering Rules'];
  for (let i = 0; i < lines; i++) {
    out.push(
      `Rule ${i}: Keep protocol invariants explicit, avoid silent truncation, and preserve deterministic cache prefixes across turns.`,
    );
  }
  return out.join('\n');
}

function fillerTurn(i: number, chars = 3200): string {
  const line = `turn ${i}: detailed architectural trace and verification output for module_${i % 17} `;
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
}

describe('compaction and leading tool_result slab placement', () => {
  beforeEach(() => resetSessionState());

  it('keeps leading tool_result blocks ahead of the slab after a [compaction, tool_use] turn', async () => {
    const req: MessagesRequest = {
      model: 'claude-opus-5-5',
      max_tokens: 4096,
      system: [{ type: 'text', text: bigSystem(), cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'compaction', content: 'Summary of earlier session work.' },
            { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'call_2', name: 'read', input: { path: 'b.ts' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'contents of a.ts' },
            { type: 'tool_result', tool_use_id: 'call_2', content: 'contents of b.ts' },
            { type: 'text', text: 'continue working on the fix' },
          ],
        },
      ],
    };

    const { body, info } = await transformRequest(enc(req));
    expect(info.compressed).toBe(true);
    expect(info.imageCount).toBeGreaterThan(0);

    const out = dec(body);
    expect(out.messages).toHaveLength(2);
    expect(out.messages![0]).toEqual(req.messages![0]);

    const blocks = out.messages![1]!.content as ContentBlock[];
    expect(blocks[0]).toEqual({ type: 'tool_result', tool_use_id: 'call_1', content: 'contents of a.ts' });
    expect(blocks[1]).toEqual({ type: 'tool_result', tool_use_id: 'call_2', content: 'contents of b.ts' });
    expect(blocks[2]!.type).toBe('image');

    const boundaryIdx = blocks.findIndex(
      (b) => b.type === 'text' && b.text === '[End of rendered context.]',
    );
    expect(boundaryIdx).toBeGreaterThan(2);
    expect(blocks[boundaryIdx + 1]).toEqual({ type: 'text', text: 'continue working on the fix' });

    // Relocated system cache_control lands on the last slab image block.
    const slabImages = blocks.slice(2, boundaryIdx).filter((b) => b.type === 'image');
    expect(slabImages.length).toBeGreaterThan(0);
    expect(slabImages[slabImages.length - 1]!.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('places the slab into the first user message after the last compaction block, not an earlier one', async () => {
    const req: MessagesRequest = {
      model: 'claude-opus-5-5',
      max_tokens: 4096,
      system: [{ type: 'text', text: bigSystem(), cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'pre-compaction opening turn' },
        {
          role: 'assistant',
          content: [
            { type: 'compaction', content: 'First summary.' },
            { type: 'text', text: 'intermediate response' },
          ],
        },
        { role: 'user', content: 'mid-session turn before second compaction' },
        {
          role: 'assistant',
          content: [
            { type: 'compaction', content: 'Second summary.' },
            { type: 'tool_use', id: 'call_post', name: 'bash', input: { command: 'ls' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_post', content: 'file1.ts' },
          ],
        },
      ],
    };

    expect(lastCompactionMessageIndex(req.messages)).toBe(3);
    expect(findSlabUserIndex(req.messages)).toBe(4);

    const { body, info } = await transformRequest(enc(req));
    expect(info.compressed).toBe(true);

    const out = dec(body);
    // Pre-compaction user messages are untouched so the slab is not dropped by Anthropic.
    expect(out.messages![0]).toEqual(req.messages![0]);
    expect(out.messages![2]).toEqual(req.messages![2]);

    const postBlocks = out.messages![4]!.content as ContentBlock[];
    expect(postBlocks[0]).toEqual({ type: 'tool_result', tool_use_id: 'call_post', content: 'file1.ts' });
    expect(postBlocks[1]!.type).toBe('image');
    expect(
      postBlocks.some(
        (b) => b.type === 'text' && b.text === '[End of rendered context.]',
      ),
    ).toBe(true);
  });

  it('leaves system as text when no user message exists after the last compaction block', async () => {
    const req: MessagesRequest = {
      model: 'claude-opus-5-5',
      max_tokens: 4096,
      system: [{ type: 'text', text: bigSystem() }],
      messages: [
        { role: 'user', content: 'pre-compaction turn' },
        {
          role: 'assistant',
          content: [{ type: 'compaction', content: 'Compacted state with no following user turn.' }],
        },
      ],
    };

    expect(findSlabUserIndex(req.messages)).toBe(-1);

    const { body, info } = await transformRequest(enc(req));
    expect(info.compressed).toBe(false);
    expect(info.reason).toBe('no_user_message');

    const out = dec(body);
    expect(out.system).toEqual(req.system);
    expect(out.messages).toEqual(req.messages);
  });

  it('protects the compaction block and post-compaction slab user turn during history collapse', async () => {
    const messages: Message[] = [
      { role: 'user', content: 'old pre-compaction prompt' },
      {
        role: 'assistant',
        content: [
          { type: 'compaction', content: 'Compacted summary of earlier work.' },
          { type: 'tool_use', id: 'call_anchor', name: 'read', input: { path: 'index.ts' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_anchor', content: 'export const x = 1;' },
          { type: 'text', text: 'first post-compaction prompt' },
        ],
      },
    ];

    for (let i = 0; i < 16; i++) {
      messages.push({ role: 'assistant', content: fillerTurn(i * 2) });
      messages.push({ role: 'user', content: fillerTurn(i * 2 + 1) });
    }

    const req: MessagesRequest = {
      model: 'claude-opus-5-5',
      max_tokens: 4096,
      system: [{ type: 'text', text: bigSystem(), cache_control: { type: 'ephemeral' } }],
      messages,
    };

    const { body, info } = await transformRequest(enc(req));
    expect(info.compressed).toBe(true);
    expect(info.collapsedTurns ?? 0).toBeGreaterThan(0);

    const out = dec(body);
    // Compaction turn and its paired user turn stay in the protected head.
    expect(out.messages![1]!.role).toBe('assistant');
    const compactionBlocks = out.messages![1]!.content as ContentBlock[];
    expect(compactionBlocks[0]!.type).toBe('compaction');
    expect(compactionBlocks[1]!.type === 'tool_use' && compactionBlocks[1]!.id).toBe('call_anchor');

    expect(out.messages![2]!.role).toBe('user');
    const headUserBlocks = out.messages![2]!.content as ContentBlock[];
    expect(headUserBlocks[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'call_anchor',
      content: 'export const x = 1;',
    });
    expect(headUserBlocks[1]!.type).toBe('image');

    // Every assistant tool_use still has matching leading tool_result in the next user message.
    for (const m of out.messages!) {
      if (!Array.isArray(m.content)) continue;
      let seenNonToolResult = false;
      for (const blk of m.content) {
        if (blk.type === 'tool_result') {
          expect(seenNonToolResult).toBe(false);
        } else {
          seenNonToolResult = true;
        }
      }
    }
  });
});
