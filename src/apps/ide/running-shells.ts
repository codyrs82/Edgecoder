// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * run_shell commands running now, by tool call id (`tc_…`), so a background task's stop button
 * (src/common/background-tasks.ts) can stop one command without stopping the turn. The executor
 * registers each command it spawns; the turn then gets what the command printed, with a note that
 * the user stopped it. Callers check the call belongs to the session or chat first.
 */

const running = new Map<string, () => void>();

/** Register a running command's stop; returns the unregister. */
export function trackShell(callId: string, stop: () => void): () => void {
  running.set(callId, stop);
  return () => {
    if (running.get(callId) === stop) running.delete(callId);
  };
}

/** Stop the command of this call; false when it isn't running (finished, or never ran here). */
export function stopShell(callId: string): boolean {
  const stop = running.get(callId);
  if (!stop) return false;
  running.delete(callId);
  stop();
  return true;
}

export function isShellRunning(callId: string): boolean {
  return running.has(callId);
}
