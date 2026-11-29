import { createWriteStream } from 'node:fs';
import { isatty } from 'node:tty';

/**
 * warp's child inherits this process's stdout, so both write one pipe or
 * socket. Node builds `process.stdout` lazily (reading `isTTY` does it, and so
 * does every `stream.pipe()`, which compares its destination against it), and
 * building it on a pipe or socket switches that shared file to non-blocking.
 * An agent that set up its stdout as blocking then gets short writes it never
 * retries, and loses the tail of large lines: `agy acp` drops part of ~150 KB
 * JSON-RPC frames, which the client can no longer parse.
 *
 * Asks the fd whether it is a terminal without building the stream, and when it
 * is not, puts a plain fd write stream in place of `process.stdout` so nothing
 * in this process ever switches the child's stdout to non-blocking. A terminal
 * is left alone: a TTY stays blocking in Node anyway.
 *
 * Returns whether stdout is a terminal.
 */
export function keepInheritedStdoutBlocking(): boolean {
  const terminal = isatty(1);
  if (!terminal) {
    const plain = createWriteStream('', { fd: 1, autoClose: false });
    Object.defineProperty(process, 'stdout', {
      configurable: true,
      enumerable: true,
      get: () => plain,
    });
  }
  return terminal;
}
