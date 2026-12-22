/**
 * Putting text on the clipboard from WSL. clip.exe is tried first because the
 * clipboard that matters here is Windows' - that's what Ctrl+V pastes - and it
 * wants UTF-16LE, so the text is encoded rather than piped as UTF-8. Wayland
 * and X11 tools follow for a plain Linux desktop.
 */

import { spawn } from "node:child_process";

import { interopEnv } from "./notify.ts";

interface Target {
  readonly exe: string;
  readonly args: readonly string[];
  /** clip.exe reads UTF-16LE reliably; the Linux tools want UTF-8. */
  readonly encoding: "utf16le" | "utf8";
  readonly wsl: boolean;
}

const TARGETS: readonly Target[] = [
  { exe: "clip.exe", args: [], encoding: "utf16le", wsl: true },
  { exe: "wl-copy", args: [], encoding: "utf8", wsl: false },
  { exe: "xclip", args: ["-selection", "clipboard"], encoding: "utf8", wsl: false },
];

function write(target: Target, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(target.exe, target.args, {
      env: target.wsl ? interopEnv() : process.env,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", () => resolve(false)); // not installed
    child.on("close", (code) => resolve(code === 0));
    child.stdin.on("error", () => resolve(false)); // died mid-write
    child.stdin.end(Buffer.from(text, target.encoding));
  });
}

/** Copy text to the clipboard; returns the tool that took it, or null if none would. */
export async function copyToClipboard(text: string): Promise<string | null> {
  for (const target of TARGETS) {
    if (await write(target, text)) return target.exe;
  }
  return null;
}
