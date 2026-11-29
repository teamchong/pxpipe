import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { transformSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const O_NONBLOCK = 0o4000;
let root: string;
let helper: string;

// The child runs on plain node: a TypeScript loader such as tsx builds
// process.stdout at startup, which would mark it non-blocking before the
// helper gets a chance.
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pxpipe-stdout-'));
  helper = join(root, 'stdout.mjs');
  const source = readFileSync(fileURLToPath(new URL('../src/warp/stdout.ts', import.meta.url)), 'utf8');
  writeFileSync(helper, transformSync(source, { loader: 'ts', format: 'esm' }).code);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

// Runs a child whose stdout is a pipe, does what warp's proxy does on every
// request (stream.pipe), and reports the open-file flags of its stdout.
const stdoutFlagsAfterPipe = (keepBlocking: boolean): number => {
  const script = `
    import { readFileSync } from 'node:fs';
    import { PassThrough } from 'node:stream';
    ${keepBlocking ? `const { keepInheritedStdoutBlocking } = await import(${JSON.stringify(helper)}); keepInheritedStdoutBlocking();` : ''}
    new PassThrough().pipe(new PassThrough());
    const flags = /flags:\\s*(\\d+)/.exec(readFileSync('/proc/self/fdinfo/1', 'utf8'))[1];
    process.stderr.write(flags);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  return Number.parseInt(result.stderr.trim(), 8);
};

describe.runIf(process.platform === 'linux')('warp stdout', () => {
  it("is switched to non-blocking by Node's own process.stdout", () => {
    expect(stdoutFlagsAfterPipe(false) & O_NONBLOCK).toBe(O_NONBLOCK);
  });

  it('stays blocking for the child once warp keeps it plain', () => {
    expect(stdoutFlagsAfterPipe(true) & O_NONBLOCK).toBe(0);
  });
});
