// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppCodeControls } from "./app-relay-client.js";

/*
 * The desktop app's agent settings (desktop/src-tauri/src/agent_settings.rs, ~/.edgecoder/agent-settings.json),
 * read by the IDE provider for what the web and iPhone may do on this Mac (security audit 2026-12-03, A5):
 *
 *   codeRelay + codeRelaySet  "Code from your phone": honoured for the app's own relay only once the owner
 *                             chose it (codeRelaySet); before that the app relay works as it always did ("on").
 *   remoteElevation           "Allow Auto and Full access from the web and iPhone": off unless turned on.
 *
 * Re-read when the file changes (checked at most once a second).
 */

interface Read {
  codeControls: AppCodeControls;
  remoteElevation: boolean;
}

export function agentSettingsReader(path = process.env.EDGECODER_AGENT_SETTINGS_FILE ?? join(homedir(), ".edgecoder", "agent-settings.json"), now: () => number = Date.now) {
  let cached: Read = { codeControls: "on", remoteElevation: false };
  let mtime = -1;
  let checkedAt = -Infinity;
  const read = (): Read => {
    const t = now();
    if (t - checkedAt < 1000) return cached;
    checkedAt = t;
    let m = 0;
    try {
      m = statSync(path).mtimeMs;
    } catch {
      mtime = 0;
      return (cached = { codeControls: "on", remoteElevation: false });
    }
    if (m === mtime) return cached;
    mtime = m;
    try {
      const j = JSON.parse(readFileSync(path, "utf8")) as { codeRelay?: unknown; codeRelaySet?: unknown; remoteElevation?: unknown };
      const chosen = j.codeRelaySet === true && (j.codeRelay === "off" || j.codeRelay === "view" || j.codeRelay === "on") ? (j.codeRelay as AppCodeControls) : "on";
      cached = { codeControls: chosen, remoteElevation: j.remoteElevation === true };
    } catch {
      // Unreadable: the safe reading for elevation, the old behaviour for the relay.
      cached = { codeControls: "on", remoteElevation: false };
    }
    return cached;
  };
  return { codeControls: () => read().codeControls, remoteElevation: () => read().remoteElevation };
}
