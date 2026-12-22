/**
 * Windows toast notifications from WSL via powershell.exe and the built-in
 * WinRT toast API (no BurntToast dependency). Handles the systemd trap:
 * services don't inherit WSL_INTEROP, so .exe interop fails inside units
 * unless the socket is located manually.
 */

import { readdirSync } from "node:fs";

import { runCommand } from "./process.ts";

const POWERSHELL_PATHS = [
  "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  "powershell.exe", // PATH fallback for non-standard Windows drives
];

// Toasts need a registered AppUserModelID; PowerShell's own works everywhere.
const POWERSHELL_APP_ID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** systemd units lack WSL_INTEROP; point it at the newest socket in /run/WSL. */
export function interopEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (env["WSL_INTEROP"] === undefined) {
    try {
      const sockets = readdirSync("/run/WSL")
        .filter((name) => name.endsWith("_interop"))
        .sort((a, b) => Number.parseInt(b) - Number.parseInt(a));
      const newest = sockets[0];
      if (newest !== undefined) env["WSL_INTEROP"] = `/run/WSL/${newest}`;
    } catch {
      // not WSL, or no sockets - let powershell.exe fail and report false
    }
  }
  return env;
}

function toastScript(title: string, body: string): string {
  // xmlEscape leaves no single quotes in content, so the PS single-quoted
  // string below cannot be broken out of.
  const xml =
    `<toast><visual><binding template="ToastGeneric">` +
    `<text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text>` +
    `</binding></visual></toast>`;
  return [
    `$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]`,
    `$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]`,
    `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
    `$xml.LoadXml('${xml}')`,
    `$toast = New-Object Windows.UI.Notifications.ToastNotification($xml)`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show($toast)`,
  ].join("\n");
}

async function run(exe: string, encoded: string): Promise<boolean> {
  const result = await runCommand(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    env: interopEnv(),
  });
  // powershell can exit 0 having printed an exception, so the status alone is
  // not proof the toast was shown
  return result.ok && !result.stderr.includes("Exception");
}

/** Show a Windows toast; resolves false (never throws) when it can't. */
export async function sendWindowsToast(title: string, body: string): Promise<boolean> {
  const encoded = Buffer.from(toastScript(title, body), "utf16le").toString("base64");
  for (const exe of POWERSHELL_PATHS) {
    if (await run(exe, encoded)) return true;
  }
  return false;
}
