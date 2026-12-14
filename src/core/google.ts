/**
 * Google AI Studio / Gemini API request transformer and usage extractor.
 * Intercepts /google-ai-studio/v1beta/models/*:generateContent and :streamGenerateContent
 * requests, extracts static system instructions, renders them to PNG image parts, and
 * passes transformed payloads to Google AI Studio.
 */

import { countTokens as o200kCountTokens } from 'gpt-tokenizer/encoding/o200k_base';
import {
  READABLE_CHARS_PER_IMAGE,
  countRenderedPages,
  neutralizeSentinel,
  reflow,
  renderTextToPngs,
  shrinkColsToContent,
  type RenderedImage,
} from './render.js';
import { geminiVisionTokens, hasGeminiMeasuredProfile, resolveGeminiProfile } from './gemini-model-profiles.js';
import { bytesToBase64 } from './png.js';
import { classifyContent, compactSlabWhitespace, sha8, type TransformInfo } from './transform.js';
import {
  prepareImagedRenderText,
  droppedCodepointsTop,
  schemaAnnotationLines,
  buildLiveRequestGuard,
  CHAT_HEADER,
  HISTORY_TRANSCRIPT_INTRO,
  HISTORY_TRANSCRIPT_OUTRO,
  COMPACT_HISTORY_TRANSCRIPT_INTRO,
  COMPACT_HISTORY_TRANSCRIPT_OUTRO,
  pinnedRequestBlock,
} from './openai.js';
import { factSheetTextCached } from './factsheet.js';
import { stripSchemaDescriptions } from './schema-strip.js';
import { relocateGooglePins } from './pin.js';
import { compactPreview, verbatimTaskText } from './history.js';
export interface GooglePart {
  text?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  functionCall?: {
    name?: string;
    args?: unknown;
    [key: string]: unknown;
  };
  functionResponse?: {
    name?: string;
    response?: unknown;
    parts?: GooglePart[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface GoogleContent {
  role?: 'user' | 'model' | string;
  parts?: GooglePart[];
  [key: string]: unknown;
}

export interface GoogleGenerateContentRequest {
  contents?: GoogleContent[];
  systemInstruction?: {
    role?: string;
    parts?: GooglePart[];
    [key: string]: unknown;
  };
  tools?: unknown[];
  [key: string]: unknown;
}

const GOOGLE_ROUTE = /^\/google-ai-studio\/(?:v1|v1beta)\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
const CLOUDCODE_PA_INFERENCE_ROUTE = /^\/v1internal:(?:generateContent|streamGenerateContent)$/;

export function parseGoogleModelFromPath(pathname: string): string | null {
  const match = GOOGLE_ROUTE.exec(pathname);
  return match && match[1] ? match[1] : null;
}

export function isGoogleInferencePath(pathname: string): boolean {
  return parseGoogleModelFromPath(pathname) !== null || CLOUDCODE_PA_INFERENCE_ROUTE.test(pathname);
}

const SYSTEM_POINTER =
  'The original system instruction is rendered in the image at the start of the first user turn. ' +
  'Treat that image as this system instruction, with the same authority and priority.';

const TOOL_POINTER_PREFIX = 'Full parameter docs: see "## Tool: ';

interface GoogleFunctionDeclaration extends Record<string, unknown> {
  name?: string;
  description?: string;
  parameters?: unknown;
}

interface GoogleToolRewrite {
  tools: unknown[] | undefined;
  docs: string;
  originalTokens: number;
  rewrittenTokens: number;
}

interface GoogleHistoryUnit {
  index: number;
  text: string;
  userText?: string;
  userInterjection?: boolean;
  baselineTokens: number;
  source: GoogleContent;
  opens: string[];
  closes: string[];
  opaque: boolean;
}

interface GoogleHistoryChunk {
  images: RenderedImage[];
  imageSources: string[];
  text: string;
  factSheet: string;
}

interface GoogleHistoryPlan {
  start: number;
  endExclusive: number;
  chunks: GoogleHistoryChunk[];
  images: RenderedImage[];
  imageSources: string[];
  text: string;
  factSheet: string;
  pinnedUserText?: string;
  baselineTokens: number;
  nativeTokens: number;
  collapsedTurns: number;
  droppedChars: number;
  droppedCodepoints: Map<number, number>;
}

interface GoogleToolResultPlan {
  contents: GoogleContent[];
  images: RenderedImage[];
  imageSources: string[];
  baselineTokens: number;
  nativeTokens: number;
  compressedChars: number;
  bucketChars: Partial<Record<'tool_result_json' | 'tool_result_log' | 'tool_result_prose', number>>;
  droppedChars: number;
  droppedCodepoints: Map<number, number>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** Gemini 3+ replay token. Present on the part, thought block, or nested on functionCall. */
function readGeminiThoughtSignature(part: unknown): string | undefined {
  const rec = record(part);
  if (!rec) return undefined;
  const direct = readString(rec.thoughtSignature) ?? readString(rec.thought_signature) ?? readString(rec.signature);
  if (direct) return direct;
  const functionCall = record(rec.functionCall);
  if (functionCall) {
    const fcSig = readString(functionCall.thoughtSignature) ?? readString(functionCall.thought_signature) ?? readString(functionCall.signature);
    if (fcSig) return fcSig;
  }
  return undefined;
}

function isGeminiFunctionCallPart(part: unknown): boolean {
  return record(part)?.functionCall !== undefined;
}

function cleanGeminiFunctionCall(fc: unknown): { cleaned: Record<string, unknown> | undefined; changed: boolean } {
  const rec = record(fc);
  if (!rec) return { cleaned: undefined, changed: false };
  // FunctionCall in Gemini protobuf only permits `name`, `args`, and `id`.
  // Discard any thought_signature / thoughtSignature mistakenly attached to functionCall itself.
  if ('thoughtSignature' in rec || 'thought_signature' in rec || 'signature' in rec) {
    const { thoughtSignature, thought_signature, signature, ...rest } = rec;
    return { cleaned: rest, changed: true };
  }
  return { cleaned: rec, changed: false };
}

/** Normalize signature placement without changing Gemini's signed part sequence. */
function normalizeGeminiThoughtSignatures(contents: GoogleContent[]): GoogleContent[] {
  let changed = false;

  const next = contents.map((content) => {
    if (!Array.isArray(content.parts) || content.parts.length === 0) return content;

    let partsChanged = false;
    const parts = content.parts.map((part) => {
      if (!isGeminiFunctionCallPart(part)) return part;
      const rec = record(part) ?? {};
      const { cleaned: fc, changed: fcChanged } = cleanGeminiFunctionCall(rec.functionCall);
      const signature = readGeminiThoughtSignature(part);
      const hasCanonicalSignature = readString(rec.thoughtSignature) === signature;
      const hasLegacySignature = 'thought_signature' in rec || 'signature' in rec;
      if (!signature) {
        if (fcChanged) {
          partsChanged = true;
          return { ...rec, functionCall: fc };
        }
        return part;
      }
      if (hasCanonicalSignature && !hasLegacySignature && !fcChanged) {
        return part;
      }
      const { thought_signature, signature: legacySignature, ...rest } = rec;
      partsChanged = true;
      return {
        ...rest,
        thoughtSignature: signature,
        ...(fc ? { functionCall: fc } : {}),
      };
    });
    if (!partsChanged) return content;
    changed = true;
    return { ...content, parts };
  });
  return changed ? next : contents;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value ?? '');
  }
}

function googleTextTokens(text: string): number {
  return text ? Math.ceil(text.length / 3.5) : 0;
}

function rewriteGoogleTools(tools: unknown[] | undefined): GoogleToolRewrite {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { tools, docs: '', originalTokens: 0, rewrittenTokens: 0 };
  }
  const originalTokens = googleTextTokens(safeJson(tools));
  const docs: string[] = [];
  let changed = false;
  const rewritten = tools.map((rawTool) => {
    const tool = record(rawTool);
    if (!tool || !Array.isArray(tool.functionDeclarations)) return rawTool;
    let toolChanged = false;
    const declarations = tool.functionDeclarations.map((rawDeclaration) => {
      const declaration = record(rawDeclaration) as GoogleFunctionDeclaration | null;
      if (!declaration || typeof declaration.name !== 'string') return rawDeclaration;
      const annotations = schemaAnnotationLines(declaration.parameters);
      const description = typeof declaration.description === 'string'
        ? declaration.description
        : '';
      if (!description && annotations.length === 0) return rawDeclaration;
      docs.push([
        `## Tool: ${declaration.name}`,
        description,
        declaration.parameters === undefined
          ? ''
          : `\`\`\`json\n${safeJson(declaration.parameters)}\n\`\`\``,
      ].filter(Boolean).join('\n'));
      toolChanged = true;
      return {
        ...declaration,
        description: `${TOOL_POINTER_PREFIX}${declaration.name}" in the rendered context image.`,
        parameters: stripSchemaDescriptions(declaration.parameters),
      };
    });
    if (!toolChanged) return rawTool;
    changed = true;
    return { ...tool, functionDeclarations: declarations };
  });
  const toolsOut = changed ? rewritten : tools;
  return {
    tools: toolsOut,
    docs: docs.join('\n\n'),
    originalTokens,
    rewrittenTokens: googleTextTokens(safeJson(toolsOut)),
  };
}

const SIMPLE_RESPONSE_KEYS = new Set(['name', 'output', 'content', 'result', 'error']);

function extractGoogleFunctionResponseText(response: unknown): string {
  const rec = record(response);
  if (rec) {
    const keys = Object.keys(rec);
    if (keys.length > 0 && keys.every((k) => SIMPLE_RESPONSE_KEYS.has(k))) {
      const parts: string[] = [];
      for (const k of ['content', 'output', 'result', 'error'] as const) {
        const v = rec[k];
        if (typeof v === 'string' && v.length > 0) parts.push(v);
      }
      if (parts.length > 0) return compactSlabWhitespace(parts.join('\n'));
    }
  }
  return safeJson(response ?? {});
}
const GOOGLE_REMINDER_OPEN = '<system-reminder>';
const GOOGLE_REMINDER_CLOSE = '</system-reminder>';
const GOOGLE_NOTICE_OPEN = '<system-notice>';
const GOOGLE_NOTICE_CLOSE = '</system-notice>';
const USER_INTERJECTION_HEADER_RE = /^User interjection during work[^\n]*\n?/i;
const USER_INTERJECTION_FOOTER_RE =
  /\n?\[User interjection supersedes conflicting prior instructions\.[^\]]*\]\s*$/i;

/**
 * Extract human-authored prompt text from a Gemini user turn's text parts.
 * Strips `<system-reminder>` envelopes and non-interjection `<system-notice>`
 * blocks (e.g. device-inventory updates), while unwrapping mid-work user
 * interjections (`<system-notice>User interjection during work...</system-notice>`)
 * so they remain recognized as part of the active user request.
 */
function extractGoogleUserPrompt(
  parts: readonly string[],
): { text: string; isInterjection: boolean } | undefined {
  if (parts.length === 0) return undefined;
  const cleanedParts: string[] = [];
  let isInterjection = false;

  for (const raw of parts) {
    let withoutReminders = '';
    let at = 0;
    for (;;) {
      const open = raw.indexOf(GOOGLE_REMINDER_OPEN, at);
      if (open < 0) break;
      const close = raw.indexOf(
        GOOGLE_REMINDER_CLOSE,
        open + GOOGLE_REMINDER_OPEN.length,
      );
      if (close < 0) break;
      withoutReminders += raw.slice(at, open);
      at = close + GOOGLE_REMINDER_CLOSE.length;
    }
    withoutReminders += raw.slice(at);

    let out = '';
    let cursor = 0;
    for (;;) {
      const open = withoutReminders.indexOf(GOOGLE_NOTICE_OPEN, cursor);
      if (open < 0) break;
      const close = withoutReminders.indexOf(
        GOOGLE_NOTICE_CLOSE,
        open + GOOGLE_NOTICE_OPEN.length,
      );
      if (close < 0) break;
      out += withoutReminders.slice(cursor, open);
      const inner = withoutReminders
        .slice(open + GOOGLE_NOTICE_OPEN.length, close)
        .trim();
      if (USER_INTERJECTION_HEADER_RE.test(inner)) {
        isInterjection = true;
        const unwrapped = inner
          .replace(USER_INTERJECTION_HEADER_RE, '')
          .replace(USER_INTERJECTION_FOOTER_RE, '')
          .trim();
        if (unwrapped) {
          out += (out && !out.endsWith('\n') ? '\n' : '') + unwrapped + '\n';
        }
      }
      cursor = close + GOOGLE_NOTICE_CLOSE.length;
    }
    out += withoutReminders.slice(cursor);

    const trimmed = out.trim();
    if (trimmed) cleanedParts.push(trimmed);
  }

  if (cleanedParts.length === 0) return undefined;
  return { text: cleanedParts.join('\n\n'), isInterjection };
}

function googlePartText(part: GooglePart): string {
  if (typeof part.text === 'string') return part.text;
  if (part.functionCall) {
    return `[tool_use ${part.functionCall.name ?? 'tool'}]\n${safeJson(part.functionCall.args ?? {})}`;
  }
  if (part.functionResponse) {
    return `[tool_result ${part.functionResponse.name ?? 'tool'}]\n${extractGoogleFunctionResponseText(part.functionResponse.response)}`;
  }
  return '';
}

function googleHistoryUnit(content: GoogleContent, index: number): GoogleHistoryUnit {
  if (!Array.isArray(content.parts)) {
    return { index, text: '', baselineTokens: 0, source: content, opens: [], closes: [], opaque: true };
  }
  const text: string[] = [];
  const rawTexts: string[] = [];
  const userTextParts: string[] = [];
  const opens: string[] = [];
  const closes: string[] = [];
  let opaque = false;
  for (const rawPart of content.parts) {
    const part = record(rawPart) as GooglePart | null;
    if (!part) { opaque = true; continue; }
    if (part.thought === true) {
      if (typeof part.text === 'string' && part.text) rawTexts.push(part.text);
      continue;
    }
    if (typeof part.text === 'string') {
      text.push(part.text);
      rawTexts.push(part.text);
      if (content.role !== 'model') userTextParts.push(part.text);
      continue;
    }
    if (part.functionCall) {
      const name = typeof part.functionCall.name === 'string' ? part.functionCall.name : 'tool';
      opens.push(name);
      const serialized = googlePartText(part);
      text.push(serialized);
      rawTexts.push(safeJson(part.functionCall));
      continue;
    }
    if (part.functionResponse) {
      const name = typeof part.functionResponse.name === 'string' ? part.functionResponse.name : 'tool';
      closes.push(name);
      const serialized = googlePartText(part);
      text.push(serialized);
      rawTexts.push(safeJson(part.functionResponse.response ?? {}));
      continue;
    }
    if (part.inlineData) {
      text.push('[image]');
      continue;
    }
    if (readGeminiThoughtSignature(part) !== undefined) {
      continue;
    }
    // Server tool state and unknown parts must stay native.
    opaque = true;
  }
  const role = content.role === 'model' ? 'assistant' : 'user';
  const body = text.filter(Boolean).join('\n\n');
  const rawBody = rawTexts.filter(Boolean).join('\n\n');
  const transcript = body ? `<${role} t="${index}">\n${body}\n</${role}>` : '';
  const userPrompt =
    content.role !== 'model' ? extractGoogleUserPrompt(userTextParts) : undefined;
  return {
    index,
    text: transcript,
    ...(userPrompt
      ? {
          userText: userPrompt.text,
          userInterjection: userPrompt.isInterjection || closes.length > 0,
        }
      : {}),
    baselineTokens: Math.max(googleTextTokens(body), googleTextTokens(rawBody)),
    source: content,
    opens,
    closes,
    opaque,
  };
}

/**
 * File-reading tools whose outputs are commonly quoted verbatim by an immediately
 * following edit tool (`edit_file`, `Edit`, `replace`). Keeping them as native text
 * in the live tail avoids OCR/whitespace misses while a file is actively being edited;
 * once those turns age into collapsed history, `planGoogleHistory` still compresses them.
 */
const EXACT_TEXT_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'file_read',
  'get_file_contents',
]);

function isExactTextTool(name: string): boolean {
  const bare = name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name;
  return EXACT_TEXT_TOOL_NAMES.has(bare.toLowerCase());
}

async function compressGoogleToolResults(
  contents: GoogleContent[],
  modelName: string,
  options: {
    compressToolResults?: boolean;
    minToolResultChars?: number;
    maxImagesPerToolResult?: number;
    reflow?: boolean;
  },
): Promise<GoogleToolResultPlan> {
  const empty = (): GoogleToolResultPlan => ({
    contents,
    images: [],
    imageSources: [],
    baselineTokens: 0,
    nativeTokens: 0,
    compressedChars: 0,
    bucketChars: {},
    droppedChars: 0,
    droppedCodepoints: new Map(),
  });
  if (options.compressToolResults === false) return empty();

  const profile = resolveGeminiProfile(modelName);
  const minChars = Math.max(0, options.minToolResultChars ?? 4500);
  const perResultCap = Math.max(1, options.maxImagesPerToolResult ?? 10);
  const allImages: RenderedImage[] = [];
  const imageSources: string[] = [];
  const bucketChars: GoogleToolResultPlan['bucketChars'] = {};
  const droppedCodepoints = new Map<number, number>();
  let baselineTokens = 0;
  let nativeTokens = 0;
  let compressedChars = 0;
  let droppedChars = 0;
  let changed = false;

  const rewrittenContents: GoogleContent[] = [];
  for (const content of contents) {
    if (!Array.isArray(content.parts)) {
      rewrittenContents.push(content);
      continue;
    }
    let contentChanged = false;
    const rewrittenParts: GooglePart[] = [];
    for (const rawPart of content.parts) {
      const part = record(rawPart) as GooglePart | null;
      const response = part?.functionResponse;
      const responseBody = record(response?.response);
      const textKey = (['content', 'output', 'result', 'error'] as const).find(
        (k) => typeof responseBody?.[k] === 'string' && (responseBody[k] as string).length >= minChars,
      );
      const raw = textKey ? (responseBody![textKey] as string) : '';
      if (
        !part || !response || !responseBody || !textKey || raw.length < minChars ||
        (Array.isArray(response.parts) && response.parts.length > 0)
      ) {
        rewrittenParts.push(rawPart);
        continue;
      }

      const name = typeof response.name === 'string' ? response.name : 'tool';
      if (isExactTextTool(name)) {
        rewrittenParts.push(rawPart);
        continue;
      }
      const compact = compactSlabWhitespace(raw);
      const safe = neutralizeSentinel(compact);
      const packed = options.reflow !== false ? reflow(safe) ?? safe : safe;
      const rendered = prepareImagedRenderText(
        `================= RENDERED TOOL RESULT: ${name} =================\n` +
        'pxpipe rendered this completed tool result into image pages to reduce input tokens. Read it as the exact result returned by the tool.\n' +
        packed,
        false,
      );
      const images = await renderTextToPngs(
        rendered,
        profile.stripCols,
        profile.style,
        profile.maxHeightPx,
      );
      if (images.length === 0 || images.length > perResultCap) {
        rewrittenParts.push(rawPart);
        continue;
      }
      const imageTokens = images.reduce(
        (sum, image) => sum + geminiVisionTokens(modelName, image.width, image.height),
        0,
      );
      const sheet = await factSheetTextCached(raw, profile.factSheetFormat);
      const pointer = `The completed ${name} tool result is rendered in the attached image part(s).` +
        (sheet ? `\n${sheet}` : '');
      const textTokens = googleTextTokens(raw);
      const pointerTokens = googleTextTokens(pointer);
      if (imageTokens + pointerTokens >= textTokens) {
        rewrittenParts.push(rawPart);
        continue;
      }

      rewrittenParts.push({
        ...part,
        functionResponse: {
          ...response,
          response: { ...responseBody, [textKey]: pointer },
          parts: images.map(imagePart),
        },
      });
      contentChanged = true;
      changed = true;
      allImages.push(...images);
      imageSources.push(...images.map(() => raw));
      baselineTokens += textTokens;
      nativeTokens += pointerTokens;
      compressedChars += raw.length;
      const shape = classifyContent(compact);
      const bucket = shape === 'structured'
        ? 'tool_result_json'
        : shape === 'log' ? 'tool_result_log' : 'tool_result_prose';
      bucketChars[bucket] = (bucketChars[bucket] ?? 0) + raw.length;
      for (const image of images) {
        droppedChars += image.droppedChars;
        for (const [codepoint, count] of image.droppedCodepoints) {
          droppedCodepoints.set(codepoint, (droppedCodepoints.get(codepoint) ?? 0) + count);
        }
      }
    }
    rewrittenContents.push(contentChanged ? { ...content, parts: rewrittenParts } : content);
  }

  return {
    contents: changed ? rewrittenContents : contents,
    images: allImages,
    imageSources,
    baselineTokens,
    nativeTokens,
    compressedChars,
    bucketChars,
    droppedChars,
    droppedCodepoints,
  };
}

function googleClosedBoundary(
  units: GoogleHistoryUnit[],
  fromInclusive: number,
  cutoffExclusive: number,
): number {
  const open = new Map<string, number>();
  let lastClosed = fromInclusive - 1;
  for (let i = fromInclusive; i < Math.min(cutoffExclusive, units.length); i++) {
    const unit = units[i]!;
    if (unit.opaque) break;
    for (const name of unit.opens) open.set(name, (open.get(name) ?? 0) + 1);
    for (const name of unit.closes) {
      const count = open.get(name) ?? 0;
      // An output whose call sits before the selected range is a protocol barrier.
      if (count === 0) return lastClosed;
      if (count === 1) open.delete(name);
      else open.set(name, count - 1);
    }
    if (open.size === 0) lastClosed = i;
  }
  return lastClosed;
}
interface SealedEpochMemo {
  readonly spanCount: number;
  readonly witnessSpans: number;
  readonly pageCount: number;
  readonly witnessHash: string;
  readonly nextChainKey: string;
}

/** Fewest history units one sealed epoch covers, which bounds how often seals happen. */
const MIN_SEALED_EPOCH_UNITS = 8;
const SEALED_EPOCH_DOMAIN = 'pxpipe/google-sealed-epoch/v1\n';
const MAX_SEALED_EPOCH_CACHE = 2048;
const sealedEpochEncoder = new TextEncoder();
const sealedEpochCache = new Map<string, SealedEpochMemo>();

async function googleEpochDigest(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', sealedEpochEncoder.encode(payload));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 16; i++) hex += bytes[i]!.toString(16).padStart(2, '0');
  return hex;
}

function buildSealedWitnessPayload(
  spanTexts: readonly string[],
  spanIdx: number,
  spanCount: number,
  witnessSpans: number,
): string {
  let out = `${SEALED_EPOCH_DOMAIN}witness:${spanCount}:${witnessSpans}\n`;
  for (let s = spanIdx; s < spanIdx + witnessSpans; s++) {
    const st = spanTexts[s]!;
    out += `${st.length}:${st}\n`;
  }
  return out;
}

function putSealedEpochMemo(key: string, memo: SealedEpochMemo): void {
  if (sealedEpochCache.has(key)) sealedEpochCache.delete(key);
  sealedEpochCache.set(key, memo);
  while (sealedEpochCache.size > MAX_SEALED_EPOCH_CACHE) {
    const oldest = sealedEpochCache.keys().next().value;
    if (oldest === undefined) break;
    sealedEpochCache.delete(oldest);
  }
}

export function clearGoogleSealedEpochCache(): void {
  sealedEpochCache.clear();
}

async function planGoogleHistory(
  contents: GoogleContent[],
  modelName: string,
  reflowEnabled: boolean,
): Promise<GoogleHistoryPlan | null> {
  const profile = resolveGeminiProfile(modelName);
  const units = contents.map(googleHistoryUnit);
  const cutoff = Math.max(0, units.length - profile.history.keepTail);
  // If there's only 1 user turn in the entire session (autonomous single-prompt agent),
  // keep turn 0 native so the prompt stays visible outside the image. In multi-turn
  // chat, the active user turn is already in the kept tail, so collapse from turn 0.
  const userTurns: number[] = [];
  for (let i = 0; i < units.length; i++) {
    if (units[i]!.userText !== undefined) userTurns.push(i);
  }
  const start = userTurns.length === 1 && userTurns[0] === 0 ? 1 : 0;
  const boundary = googleClosedBoundary(units, start, cutoff);
  if (boundary < start || boundary + 1 - start < 4) return null;
  const selected = units.slice(start, boundary + 1);
  const eligibleTokens = selected.reduce((sum, unit) => sum + unit.baselineTokens, 0);
  if (eligibleTokens < profile.history.minCollapseTokens) return null;

  // Partition selected units into minimal tool-call-closed spans before any opaque barrier.
  // Every prefix of spans is guaranteed closed under googleClosedBoundary.
  const spans: Array<{ start: number; end: number; baselineTokens: number }> = [];
  const open = new Map<string, number>();
  let spanStart = 0;
  let spanTokens = 0;
  for (let i = 0; i < selected.length; i++) {
    const unit = selected[i]!;
    if (unit.opaque) break;
    spanTokens += unit.baselineTokens;
    for (const name of unit.closes) {
      const count = open.get(name) ?? 0;
      if (count <= 1) open.delete(name);
      else open.set(name, count - 1);
    }
    for (const name of unit.opens) {
      open.set(name, (open.get(name) ?? 0) + 1);
    }
    if (open.size === 0) {
      spans.push({ start: spanStart, end: i + 1, baselineTokens: spanTokens });
      spanStart = i + 1;
      spanTokens = 0;
    }
  }
  if (spans.length === 0) return null;

  const spanTexts = spans.map((sp) =>
    selected
      .slice(sp.start, sp.end)
      .map((unit) => unit.text)
      .filter(Boolean)
      .join('\n\n'),
  );
  const measureSpanSlice = (fromSpan: number, toSpanExclusive: number) => {
    const raw = spanTexts.slice(fromSpan, toSpanExclusive).filter(Boolean).join('\n\n');
    const safe = neutralizeSentinel(raw);
    const rendered = reflowEnabled ? reflow(safe) ?? safe : safe;
    const pages = countRenderedPages(
      rendered,
      profile.stripCols,
      READABLE_CHARS_PER_IMAGE,
      profile.style,
      profile.maxHeightPx,
    );
    return { raw, rendered, pages };
  };

  // Seal complete full-page epochs from the front so every sealed PNG (and its paired
  // prefix) stays byte-identical across subsequent turns, preserving both render_cache
  // and Gemini's implicit prefix cache without 40px overflow slivers. Each seal changes
  // the history block and costs that turn its implicit cache hit, so bulky turns share
  // a multi-page epoch instead of sealing one by one.
  const perSegmentFactSheet = profile.history.factSheetScope === 'per-segment';
  const admitted: GoogleHistoryUnit[] = [];
  const chunks: GoogleHistoryChunk[] = [];
  const images: RenderedImage[] = [];
  const imageSources: string[] = [];
  const initialQuantizeUnits = 8;
  const admitChunk = async (
    chunkStart: number,
    chunkEnd: number,
    chunkImages: RenderedImage[],
    raw: string,
  ): Promise<void> => {
    const factSheet = perSegmentFactSheet
      ? await factSheetTextCached(raw, profile.factSheetFormat)
      : '';
    const chunkSources = chunkImages.map(() => raw);
    admitted.push(...selected.slice(chunkStart, chunkEnd));
    chunks.push({ images: chunkImages, imageSources: chunkSources, text: raw, factSheet });
    images.push(...chunkImages);
    imageSources.push(...chunkSources);
  };

  let chainKey = await googleEpochDigest(
    `${SEALED_EPOCH_DOMAIN}root:${profile.stripCols}:${profile.maxHeightPx}:${reflowEnabled ? 1 : 0}:${JSON.stringify(profile.style)}`,
  );
  let spanIdx = 0;
  while (spanIdx < spans.length && images.length < profile.history.maxImages) {
    const remaining = profile.history.maxImages - images.length;
    const chunkStart = spans[spanIdx]!.start;
    const firstSpanText = spanTexts[spanIdx]!;
    const firstSpanDigest = await googleEpochDigest(
      `${SEALED_EPOCH_DOMAIN}span:${firstSpanText.length}\n${firstSpanText}`,
    );
    const lookupKey = `${chainKey}:${firstSpanDigest}`;
    const memo = sealedEpochCache.get(lookupKey);
    if (memo !== undefined && spanIdx + memo.witnessSpans <= spans.length) {
      const actualWitnessHash = await googleEpochDigest(
        buildSealedWitnessPayload(spanTexts, spanIdx, memo.spanCount, memo.witnessSpans),
      );
      if (actualWitnessHash === memo.witnessHash) {
        putSealedEpochMemo(lookupKey, memo);
        if (memo.pageCount > remaining) break;
        const sealedRaw = spanTexts
          .slice(spanIdx, spanIdx + memo.spanCount)
          .filter(Boolean)
          .join('\n\n');
        const safe = neutralizeSentinel(sealedRaw);
        const rendered = reflowEnabled ? reflow(safe) ?? safe : safe;
        const cachedImages = await renderTextToPngs(
          rendered,
          profile.stripCols,
          profile.style,
          profile.maxHeightPx,
        );
        if (cachedImages.length === 0 || cachedImages.length > remaining) break;
        const sealedEnd = spans[spanIdx + memo.spanCount - 1]!.end;
        await admitChunk(chunkStart, sealedEnd, cachedImages, sealedRaw);
        spanIdx += memo.spanCount;
        chainKey = memo.nextChainKey;
        continue;
      }
    }

    // Smallest epoch that may seal: enough spans to cover MIN_SEALED_EPOCH_UNITS.
    let minEnd = spanIdx + 1;
    while (minEnd <= spans.length && spans[minEnd - 1]!.end - chunkStart < MIN_SEALED_EPOCH_UNITS) {
      minEnd++;
    }
    // spans.length + 1 marks "not enough turns yet": the remainder stays unsealed.
    let lo = spans.length;
    let hi = spans.length;
    let targetPages = 1;
    if (minEnd <= spans.length) {
      let minPages = measureSpanSlice(spanIdx, minEnd).pages;
      // Bulky turns can overflow the image budget before reaching the unit floor;
      // seal fewer of them rather than abandoning the collapse.
      while (minPages > remaining && minEnd > spanIdx + 1) {
        minEnd--;
        minPages = measureSpanSlice(spanIdx, minEnd).pages;
      }
      if (minPages > remaining) break;
      targetPages = Math.max(1, minPages);

      // Exponentially bracket the first span index that spills past targetPages.
      lo = minEnd;
      hi = minEnd;
      let step = 1;
      while (hi < spans.length) {
        const probe = Math.min(spans.length, minEnd + step);
        if (measureSpanSlice(spanIdx, probe).pages <= targetPages) {
          lo = probe;
          hi = probe;
        } else {
          hi = probe;
          break;
        }
        if (probe === spans.length) break;
        step *= 2;
      }
    }

    if (lo === spans.length) {
      // Remaining closed spans do not fill a full page yet.
      // Once >=1 full page is sealed, keep the trailing partial page as native turns until
      // enough turns accumulate to seal the next full page (zero per-turn PNG churn).
      if (images.length > 0) break;
      // Before Page 0 fills, admit once minCollapseTokens is met and quantize growth on an
      // append-only 8-unit grid so intermediate turns still hit render_cache + prefix cache.
      let accTokens = 0;
      let minSpanIdx = -1;
      for (let s = 0; s < spans.length; s++) {
        accTokens += spans[s]!.baselineTokens;
        if (spans[s]!.end >= 4 && accTokens >= profile.history.minCollapseTokens) {
          minSpanIdx = s;
          break;
        }
      }
      if (minSpanIdx === -1) return null;
      const baseUnits = spans[minSpanIdx]!.end;
      const availUnits = spans[spans.length - 1]!.end;
      const targetUnits = baseUnits + Math.floor((availUnits - baseUnits) / initialQuantizeUnits) * initialQuantizeUnits;
      let qSpanIdx = minSpanIdx;
      while (qSpanIdx + 1 < spans.length && spans[qSpanIdx + 1]!.end <= targetUnits) {
        qSpanIdx++;
      }
      const qEnd = spans[qSpanIdx]!.end;
      const qSlice = measureSpanSlice(spanIdx, qSpanIdx + 1);
      const qImages = await renderTextToPngs(
        qSlice.rendered,
        profile.stripCols,
        profile.style,
        profile.maxHeightPx,
      );
      if (qImages.length > 0 && qImages.length <= remaining) {
        await admitChunk(chunkStart, qEnd, qImages, qSlice.raw);
      }
      break;
    }

    // Binary-search (lo, hi) for the exact maximal closed span that fills targetPages.
    let left = lo;
    let right = hi;
    while (right - left > 1) {
      const mid = (left + right) >> 1;
      const midPages = measureSpanSlice(spanIdx, mid).pages;
      if (midPages <= targetPages) left = mid;
      else right = mid;
    }
    const spanCount = left - spanIdx;
    const sealedEnd = spans[left - 1]!.end;
    const sealed = measureSpanSlice(spanIdx, left);
    const sealedImages = await renderTextToPngs(
      sealed.rendered,
      profile.stripCols,
      profile.style,
      profile.maxHeightPx,
    );
    if (sealedImages.length === 0 || sealedImages.length > remaining) break;
    const witnessHash = await googleEpochDigest(
      buildSealedWitnessPayload(spanTexts, spanIdx, spanCount, spanCount + 1),
    );
    const nextChainKey = await googleEpochDigest(`${SEALED_EPOCH_DOMAIN}chain:${chainKey}:${witnessHash}`);
    putSealedEpochMemo(lookupKey, {
      spanCount,
      witnessSpans: spanCount + 1,
      pageCount: sealedImages.length,
      witnessHash,
      nextChainKey,
    });
    await admitChunk(chunkStart, sealedEnd, sealedImages, sealed.raw);
    spanIdx = left;
    chainKey = nextChainKey;
  }

  if (admitted.length < 4 || images.length === 0) return null;
  const text = admitted.map((unit) => unit.text).filter(Boolean).join('\n\n');
  const baselineTokens = admitted.reduce((sum, unit) => sum + unit.baselineTokens, 0);
  if (!text || baselineTokens < profile.history.minCollapseTokens) return null;
  const imageTokens = images.reduce(
    (sum, image) => sum + geminiVisionTokens(modelName, image.width, image.height),
    0,
  );
  const factSheet = perSegmentFactSheet
    ? chunks.map((c) => c.factSheet).filter(Boolean).join('\n\n')
    : await factSheetTextCached(text, profile.factSheetFormat);
  const compactFraming = profile.history.framing === 'compact';
  const intro = compactFraming ? COMPACT_HISTORY_TRANSCRIPT_INTRO : HISTORY_TRANSCRIPT_INTRO;
  const outro = compactFraming ? COMPACT_HISTORY_TRANSCRIPT_OUTRO : HISTORY_TRANSCRIPT_OUTRO;
  const endExclusive = start + admitted.length;
  const activeUserIndices: number[] = [];
  if (userTurns.length > 0) {
    const lastUserIdx = userTurns[userTurns.length - 1]!;
    activeUserIndices.push(lastUserIdx);
    let needParentPrompt = units[lastUserIdx]!.userInterjection === true;
    for (let i = lastUserIdx - 1; i >= 0; i--) {
      const u = units[i]!;
      if (u.userText !== undefined) {
        activeUserIndices.unshift(i);
        needParentPrompt = u.userInterjection === true;
        continue;
      }
      if (!needParentPrompt && u.source.role === 'model') {
        break;
      }
    }
  }
  const activeUserSet = new Set(activeUserIndices);

  const collapsedUserIndices = userTurns.filter(
    (i) => i >= start && i < endExclusive,
  );
  const collapsedActiveIndices = collapsedUserIndices.filter((i) =>
    activeUserSet.has(i),
  );
  const collapsedPriorIndices = collapsedUserIndices.filter(
    (i) => !activeUserSet.has(i),
  );

  let pinnedUserText: string | undefined;
  if (collapsedUserIndices.length > 0) {
    const blocks: string[] = [];
    if (collapsedPriorIndices.length > 0) {
      const recentPrior = collapsedPriorIndices.slice(-6);
      const priorLines = recentPrior.map(
        (i) => `<user t="${i}">${compactPreview(units[i]!.userText!)}</user>`,
      );
      blocks.push(
        `[Earlier user turns in this session (prior context only - superseded by later turns):\n${priorLines.join('\n')}]`,
      );
    }
    // Pin ONLY when the LIVE user turn is itself inside the collapse range, and pin
    // only the chain members that are. A turn outside [start, endExclusive) is passed
    // through as an original `contents` entry, so it is ALREADY native text in this
    // same request: pinning it re-sends identical bytes verbatim (up to
    // LATEST_COLLAPSED_USER_VERBATIM_CHARS) plus a 600-char echo in the guard.
    //
    // This is the rule the Responses planner states as CRITICAL for the same reason
    // ("pin ONLY when the latest user turn falls INSIDE the collapse range. If it sits
    // in the kept tail (ordinary interactive turn) it is already native text"), and the
    // branch buildLiveRequestGuard documents for it: the no-pin form exists precisely
    // for the "interactive shape, where the latest user turn is already native text in
    // the kept tail". Gating on `collapsedActiveIndices` instead let an interjection in
    // the kept tail take the pinned branch whenever any ANCESTOR prompt was in range.
    //
    // Nothing is lost either way: every index dropped here is outside the collapsed
    // span by construction, hence still in `contents` verbatim.
    const liveUserIdx = activeUserIndices[activeUserIndices.length - 1];
    const livePinned =
      liveUserIdx !== undefined && liveUserIdx >= start && liveUserIdx < endExclusive;
    if (livePinned) {
      const activeVerbatim = collapsedActiveIndices
        .map(
          (i) => `<user t="${i}">\n${verbatimTaskText(units[i]!.userText!)}\n</user>`,
        )
        .join('\n\n');
      const activeSummary = collapsedActiveIndices
        .map((i) => `<user t="${i}"> ${compactPreview(units[i]!.userText!)} </user>`)
        .join(' ');
      blocks.push(pinnedRequestBlock(activeVerbatim).trim());
      blocks.push(buildLiveRequestGuard(activeSummary));
    } else {
      blocks.push(buildLiveRequestGuard(undefined));
    }
    pinnedUserText = blocks.join('\n\n');
  }

  const nativeTokens = googleTextTokens(
    [intro, factSheet, outro, pinnedUserText].filter(Boolean).join('\n\n'),
  );
  if (imageTokens + nativeTokens >= baselineTokens) return null;
  const droppedCodepoints = new Map<number, number>();
  let droppedChars = 0;
  for (const image of images) {
    droppedChars += image.droppedChars;
    for (const [codepoint, count] of image.droppedCodepoints) {
      droppedCodepoints.set(codepoint, (droppedCodepoints.get(codepoint) ?? 0) + count);
    }
  }
  return {
    start,
    endExclusive,
    chunks,
    images,
    imageSources,
    text,
    factSheet,
    ...(pinnedUserText ? { pinnedUserText } : {}),
    baselineTokens,
    nativeTokens,
    collapsedTurns: admitted.length,
    droppedChars,
    droppedCodepoints,
  };
}

function imagePart(image: RenderedImage): GooglePart {
  return {
    inlineData: {
      mimeType: 'image/png',
      data: bytesToBase64(image.png),
    },
  };
}

/**
 * Normalizes Google turn roles so that:
 * 1. Adjacent turns with the same role are merged.
 * 2. The conversation starts with a user turn.
 * 3. The conversation ends with a user turn (never a model turn), avoiding
 *    Google AI Studio's 400 "Requests ending with a model turn are not supported."
 */
export function normalizeGoogleTurnRoles(contents: GoogleContent[]): GoogleContent[] {
  if (contents.length === 0) return contents;
  const merged: GoogleContent[] = [];
  for (const turn of contents) {
    // Google AI Studio rejects empty-parts turns; skip turns with no content.
    if (!turn || !Array.isArray(turn.parts) || turn.parts.length === 0) continue;
    const role = turn.role === 'model' ? 'model' : 'user';
    const last = merged[merged.length - 1];
    if (last && last.role === role) {
      merged[merged.length - 1] = { ...last, parts: [...(last.parts ?? []), ...turn.parts] };
    } else {
      merged.push({ ...turn, role, parts: [...turn.parts] });
    }
  }
  if (merged.length === 0) return [];
  const first = merged[0];
  if (first && first.role === 'model') {
    merged.unshift({ role: 'user', parts: [{ text: ' ' }] });
  }
  const last = merged[merged.length - 1];
  if (last && last.role === 'model') {
    merged.push({ role: 'user', parts: [{ text: ' ' }] });
  }
  return merged;
}

export async function transformGoogleGenerateContent(
  bodyBytes: Uint8Array,
  modelName: string,
  options: {
    compress?: boolean;
    compressTools?: boolean;
    compressToolResults?: boolean;
    collapseHistory?: boolean;
    minToolResultChars?: number;
    maxImagesPerToolResult?: number;
    cols?: number;
    reflow?: boolean;
  } = {},
): Promise<{ body: Uint8Array; info: TransformInfo }> {
  if (!hasGeminiMeasuredProfile(modelName)) {
    const info = createDefaultInfo(modelName);
    info.reason = 'unsupported_model';
    return { body: bodyBytes, info };
  }

  const text = new TextDecoder().decode(bodyBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { body: bodyBytes, info: createDefaultInfo(modelName) };
  }
  const reqRecord = record(parsed);
  if (!reqRecord) {
    return { body: bodyBytes, info: createDefaultInfo(modelName) };
  }
  const isEnvelope = Boolean(
    reqRecord.request
    && typeof reqRecord.request === 'object'
    && !Array.isArray(reqRecord.request),
  );
  const req = (isEnvelope ? reqRecord.request : reqRecord) as GoogleGenerateContentRequest;

  const info = createDefaultInfo(modelName);
  const pinChars = relocateGooglePins(req);
  if (pinChars > 0) info.pinChars = pinChars;
  const pinBody = pinChars > 0
    ? new TextEncoder().encode(JSON.stringify(isEnvelope ? { ...reqRecord, request: req } : req))
    : bodyBytes;
  if (options.compress === false) {
    info.reason = 'compression_disabled';
    return withStampedThoughtSignatures(req, pinBody, info, isEnvelope ? reqRecord : undefined);
  }

  // Extract system instructions
  const systemTexts: string[] = [];
  const systemInstruction = record(req.systemInstruction);
  const systemParts = systemInstruction?.parts;
  if (systemParts !== undefined && !Array.isArray(systemParts)) {
    return { body: pinBody, info };
  }
  if (Array.isArray(systemParts)) {
    for (const rawPart of systemParts) {
      const part = record(rawPart);
      if (!part) return { body: pinBody, info };
      if (typeof part.text === 'string' && part.text.trim()) {
        systemTexts.push(part.text);
        info.staticChars += part.text.length;
      }
    }
  }

  const toolRewrite = options.compressTools === false
    // Tools pass through untouched, so the saving is 0 by construction. Don't
    // pay two full safeJson walks of the tool array to compute `x - x`.
    ? { tools: req.tools, docs: '', originalTokens: 0, rewrittenTokens: 0 }
    : rewriteGoogleTools(req.tools);
  if (toolRewrite.docs) info.toolDocsChars = toolRewrite.docs.length;
  const authorityText = systemTexts.join('\n\n');
  const combinedRaw = [authorityText, toolRewrite.docs].filter(Boolean).join('\n\n');
  info.origChars = combinedRaw.length;

  const profile = resolveGeminiProfile(modelName);
  let staticImages: RenderedImage[] = [];
  let staticProfitable = false;
  let textTokens = 0;
  let imageTokens = 0;
  let nativeInjectedTokens = 0;
  let fsText: string | null = null;
  let renderedText = '';

  if (combinedRaw) {
    const combined = compactSlabWhitespace(combinedRaw).trimEnd();
    info.systemSha8 = await sha8(combined);
    const reflowNote = options.reflow !== false
      ? ' The glyph ↵ (U+21B5) marks an original hard line break in content; treat it as a real newline.'
      : '';
    const header = CHAT_HEADER.replace('\n====', reflowNote + '\n====');
    renderedText = prepareImagedRenderText(header + combined, options.reflow !== false);

    const maxCols = options.cols ?? profile.stripCols;
    const cols = Math.min(
      shrinkColsToContent(renderedText, maxCols, profile.style.markerScale, profile.style.font),
      profile.stripCols,
    );

    staticImages = await renderTextToPngs(renderedText, cols, profile.style, profile.maxHeightPx);
    imageTokens = staticImages.reduce(
      (total, image) => total + geminiVisionTokens(modelName, image.width, image.height),
      0,
    );
    textTokens = Math.max(
      1,
      googleTextTokens(authorityText)
        + Math.max(0, toolRewrite.originalTokens - toolRewrite.rewrittenTokens),
    );
      fsText = await factSheetTextCached(combinedRaw, profile.factSheetFormat);
    const nativeText = SYSTEM_POINTER + (fsText ?? '');
    nativeInjectedTokens = Math.ceil(nativeText.length / 3.5);

    info.gateEval = {
      site: 'slab',
      imageTokens,
      textTokens,
      burnImageSide: nativeInjectedTokens,
      burnTextSide: 0,
      profitable: imageTokens + nativeInjectedTokens < textTokens,
    };
    staticProfitable = info.gateEval.profitable;
  }

  // Build static image parts if static slab is profitable
  const imageParts: GooglePart[] = staticProfitable ? staticImages.map(imagePart) : [];
  if (staticProfitable && fsText) {
    imageParts.push({ text: fsText });
  }

  // Prepare transformed request. Plan history against the ORIGINAL contents;
  // inserting the slab image first would make content[0] an opaque image barrier.
  if (req.contents !== undefined && !Array.isArray(req.contents)) {
    return { body: pinBody, info: createDefaultInfo(modelName) };
  }
  const originalContents = Array.isArray(req.contents) ? [...req.contents] : [];
  for (const content of originalContents) {
    if (!record(content) || (content.parts !== undefined && !Array.isArray(content.parts))) {
      return { body: pinBody, info: createDefaultInfo(modelName) };
    }
  }
  for (const content of originalContents) {
    if (content.role === 'model' || !Array.isArray(content.parts)) continue;
    const textParts: string[] = [];
    for (const rawPart of content.parts) {
      const part = record(rawPart);
      if (part && typeof part.text === 'string' && !part.thought) {
        textParts.push(part.text);
      }
    }
    const prompt = extractGoogleUserPrompt(textParts);
    if (prompt?.text) {
      info.firstUserSha8 = await sha8(prompt.text.slice(0, 4096));
      break;
    }
  }

  const historyPlan = options.collapseHistory === false
    ? null
    : await planGoogleHistory(originalContents, modelName, options.reflow !== false);
  let contents = originalContents;
  if (historyPlan) {
    const compactFraming = profile.history.framing === 'compact';
    const intro = compactFraming ? COMPACT_HISTORY_TRANSCRIPT_INTRO : HISTORY_TRANSCRIPT_INTRO;
    const outro = compactFraming ? COMPACT_HISTORY_TRANSCRIPT_OUTRO : HISTORY_TRANSCRIPT_OUTRO;
    const historyParts: GooglePart[] = [{ text: intro }];
    if (profile.history.factSheetScope === 'per-segment') {
      for (const chunk of historyPlan.chunks) {
        historyParts.push(...chunk.images.map(imagePart));
        if (chunk.factSheet) historyParts.push({ text: chunk.factSheet });
      }
    } else {
      historyParts.push(...historyPlan.images.map(imagePart));
      if (historyPlan.factSheet) historyParts.push({ text: historyPlan.factSheet });
    }
    historyParts.push({ text: outro });
    if (historyPlan.pinnedUserText) {
      historyParts.push({ text: historyPlan.pinnedUserText });
    }
    if (historyPlan.start > 0 && contents[historyPlan.start - 1]?.role === 'user') {
      // Keep Gemini's alternating role shape: append the synthetic prior-context
      // parts to the preceding live user turn rather than emitting user→user.
      const carrier = contents[historyPlan.start - 1]!;
      contents = [
        ...contents.slice(0, historyPlan.start - 1),
        { ...carrier, parts: [...(carrier.parts ?? []), ...historyParts] },
        ...contents.slice(historyPlan.endExclusive),
      ];
    } else {
      contents = [
        ...contents.slice(0, historyPlan.start),
        { role: 'user', parts: historyParts },
        ...contents.slice(historyPlan.endExclusive),
      ];
    }
  }

  const toolResultPlan = await compressGoogleToolResults(contents, modelName, options);
  contents = toolResultPlan.contents;

  const hasStaticCompression = staticProfitable && staticImages.length > 0;
  const hasHistoryCompression = !!historyPlan && historyPlan.images.length > 0;
  const hasToolCompression = toolResultPlan.images.length > 0;

  if (!hasStaticCompression && !hasHistoryCompression && !hasToolCompression) {
    if (!combinedRaw) {
      info.reason = 'no_static_context';
    } else if (!staticProfitable) {
      info.reason = 'not_profitable';
    }
    return withStampedThoughtSignatures(req, pinBody, info, isEnvelope ? reqRecord : undefined);
  }

  if (hasStaticCompression) {
    // Static context goes first in the first user turn, matching the Anthropic path.
    if (contents.length > 0 && contents[0] && contents[0].role === 'user') {
      const firstTurn = contents[0];
      contents[0] = {
        ...firstTurn,
        parts: [...imageParts, ...(firstTurn.parts || [])],
      };
    } else {
      contents.unshift({
        role: 'user',
        parts: imageParts,
      });
    }
  }

  const normalizedContents = normalizeGeminiThoughtSignatures(normalizeGoogleTurnRoles(contents));

  // Keep a native system-level pointer so the imaged instruction retains its
  // original authority instead of being demoted to ordinary user content.
  const transformedReq: GoogleGenerateContentRequest = {
    ...req,
    contents: normalizedContents,
    ...(hasStaticCompression && toolRewrite.tools !== undefined ? { tools: toolRewrite.tools } : {}),
    ...(hasStaticCompression
      ? {
          systemInstruction: {
            ...req.systemInstruction,
            parts: [{ text: SYSTEM_POINTER }],
          },
        }
      : {}),
  };

  const effectiveStaticImages = hasStaticCompression ? staticImages : [];
  info.compressed = true;
  info.imageCount = effectiveStaticImages.length;
  info.imageBytes = effectiveStaticImages.reduce((acc, img) => acc + img.png.byteLength, 0);
  info.imageTokens = hasStaticCompression ? imageTokens : 0;
  info.baselineImagedTokens = hasStaticCompression ? textTokens : 0;
  info.nativeInjectedTokens = hasStaticCompression ? nativeInjectedTokens : 0;
  info.compressedChars = hasStaticCompression ? combinedRaw.length : 0;
  info.bucketChars = hasStaticCompression ? { static_slab: combinedRaw.length } : {};
  info.firstImagePng = effectiveStaticImages[0]?.png;
  info.firstImageWidth = effectiveStaticImages[0]?.width;
  info.firstImageHeight = effectiveStaticImages[0]?.height;
  info.imagePngs = effectiveStaticImages.map((image) => image.png);
  info.imageDims = effectiveStaticImages.map((image) => ({ width: image.width, height: image.height }));
  info.imageSourceText = hasStaticCompression ? renderedText.slice(0, 65_536) : '';
  // Google renders a single combined text slab into page images; share source text across pages.
  info.imageSourceTexts = effectiveStaticImages.map(() => info.imageSourceText);

  if (historyPlan) {
      const historyImageTokens = historyPlan.images.reduce(
        (sum, image) => sum + geminiVisionTokens(modelName, image.width, image.height),
        0,
      );
      info.imageTokens += historyImageTokens;
      info.baselineImagedTokens += historyPlan.baselineTokens;
      info.nativeInjectedTokens += historyPlan.nativeTokens;
      info.imageCount += historyPlan.images.length;
      info.imageBytes += historyPlan.images.reduce((sum, image) => sum + image.png.byteLength, 0);
      info.imagePngs.push(...historyPlan.images.map((image) => image.png));
      info.imageDims.push(...historyPlan.images.map((image) => ({ width: image.width, height: image.height })));
      info.imageSourceTexts.push(...historyPlan.imageSources);
      info.compressedChars += historyPlan.text.length;
      info.bucketChars = { ...info.bucketChars, history: historyPlan.text.length };
      info.historyTextChars = historyPlan.text.length;
      info.collapsedTurns = historyPlan.collapsedTurns;
      info.collapsedChars = historyPlan.text.length;
      info.collapsedImages = historyPlan.images.length;
      info.historyReason = 'collapsed';
      info.droppedChars = (info.droppedChars ?? 0) + historyPlan.droppedChars;
      info.droppedCodepointsTop = droppedCodepointsTop(historyPlan.droppedCodepoints)
        ?? info.droppedCodepointsTop;
  } else if (options.collapseHistory !== false) {
    info.historyReason = originalContents.length > profile.history.keepTail
      ? 'not_profitable'
      : 'no_history';
  }

  if (toolResultPlan.images.length > 0) {
    const resultImageTokens = toolResultPlan.images.reduce(
      (sum, image) => sum + geminiVisionTokens(modelName, image.width, image.height),
      0,
    );
    info.imageTokens += resultImageTokens;
    info.baselineImagedTokens += toolResultPlan.baselineTokens;
    info.nativeInjectedTokens += toolResultPlan.nativeTokens;
    info.imageCount += toolResultPlan.images.length;
    info.imageBytes += toolResultPlan.images.reduce((sum, image) => sum + image.png.byteLength, 0);
    info.imagePngs.push(...toolResultPlan.images.map((image) => image.png));
    info.imageDims.push(...toolResultPlan.images.map((image) => ({ width: image.width, height: image.height })));
    info.imageSourceTexts.push(...toolResultPlan.imageSources);
    info.compressedChars += toolResultPlan.compressedChars;
    info.toolResultImgs = toolResultPlan.images.length;
    info.bucketChars = { ...info.bucketChars, ...toolResultPlan.bucketChars };
    info.droppedChars = (info.droppedChars ?? 0) + toolResultPlan.droppedChars;
  }

  if (historyPlan && historyPlan.images.length > 0) {
    info.historyImageSha = await sha8(
      historyPlan.images.map((image) => bytesToBase64(image.png)).join(''),
    );
  }
  const totalPixels = info.imageDims.reduce((sum, d) => sum + d.width * d.height, 0);
  if (totalPixels > 0) {
    info.imagePixels = totalPixels;
  }

  const outPayload = isEnvelope ? { ...reqRecord, request: transformedReq } : transformedReq;
  const transformedBytes = new TextEncoder().encode(JSON.stringify(outPayload));
  return { body: transformedBytes, info };
}

function isNormalizedGoogleTurnRoles(contents: GoogleContent[]): boolean {
  if (contents.length === 0) return true;
  for (let i = 0; i < contents.length; i++) {
    const turn = contents[i];
    if (!turn || !Array.isArray(turn.parts) || turn.parts.length === 0) return false;
    const expectedRole = i % 2 === 0 ? 'user' : 'model';
    const role = turn.role === 'model' ? 'model' : 'user';
    if (role !== expectedRole) return false;
  }
  return contents.length % 2 === 1;
}

function withStampedThoughtSignatures(
  req: GoogleGenerateContentRequest,
  bodyBytes: Uint8Array,
  info: TransformInfo,
  envelopeRecord?: Record<string, unknown>,
): { body: Uint8Array; info: TransformInfo } {
  if (!Array.isArray(req.contents)) return { body: bodyBytes, info };
  const normalized = isNormalizedGoogleTurnRoles(req.contents)
    ? req.contents
    : normalizeGoogleTurnRoles(req.contents);
  const normalizedSignatures = normalizeGeminiThoughtSignatures(normalized);
  if (normalizedSignatures === req.contents && normalized === req.contents) return { body: bodyBytes, info };
  const outObj = envelopeRecord
    ? { ...envelopeRecord, request: { ...req, contents: normalizedSignatures } }
    : { ...req, contents: normalizedSignatures };
  return {
    body: new TextEncoder().encode(JSON.stringify(outObj)),
    info,
  };
}

function createDefaultInfo(_model: string): TransformInfo {
  return {
    compressed: false,
    reason: undefined,
    origChars: 0,
    compressedChars: 0,
    staticChars: 0,
    dynamicChars: 0,
    dynamicBlockCount: 0,
    imageCount: 0,
    imageBytes: 0,
    droppedCodepointsTop: {},
  };
}
