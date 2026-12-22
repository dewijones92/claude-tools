/**
 * Running a subprocess and collecting its output, in one place.
 *
 * Four call sites had grown their own version of this with four different
 * result shapes and four different ideas about failure, and only one of them
 * decoded output correctly. Multi-byte UTF-8 characters are split across chunk
 * boundaries by the stream, so `chunk.toString()` on each Buffer corrupts any
 * non-ASCII text that straddles a boundary - a real risk for `claude agents
 * --json`, whose `name` field carries arbitrary prompt text. `setEncoding`
 * makes the stream do the decoding, which is the only way to get it right.
 *
 * The interactive fzf picker is deliberately NOT built on this: it inherits a
 * TTY, streams items into stdin and treats an empty selection as cancellation,
 * none of which a collect-the-output helper should try to model.
 */

import { spawn } from "node:child_process";

export interface CommandResult {
  /** Exit status; null when the command never ran or was killed on timeout. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
  /** Set when the failure was ours (spawn error, timeout) rather than the command's. */
  readonly error: string | null;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Passed to the command's stdin, which is then closed. */
  readonly stdin?: string;
}

/**
 * Never rejects. A command that cannot start is a result with `ok: false` and
 * an `error`, not an exception - every caller here is on a path where throwing
 * would abort something more important than the command itself.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (code: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ code, stdout, stderr, ok: code === 0 && error === null, error });
    };

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(null, `timed out after ${String(options.timeoutMs)}ms`);
      }, options.timeoutMs);
    }

    // let the stream decode: a multi-byte character split across two chunks
    // is corrupted by per-chunk Buffer.toString()
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));

    child.on("error", (error: Error) => finish(null, error.message));
    child.on("close", (code) => finish(code, null));

    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        /* the command may exit before we finish writing; close decides the outcome */
      });
      child.stdin.end(options.stdin);
    }
  });
}

/** stderr trimmed to something loggable, preferring our own error when there is one. */
export function failureDetail(result: CommandResult): string {
  if (result.error !== null) return result.error;
  return `exit ${String(result.code)}: ${result.stderr.trim().slice(0, 300)}`;
}
