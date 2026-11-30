// Project folders that are gone (a wiped temp folder, a removed git worktree, a moved repo). The
// Code sidebar checks its folders before anything opens one, shows a missing one greyed with
// "Folder missing" and offers Locate…, Remove from list and (with a known remote) Clone from
// GitHub. Nothing opens a missing folder by itself, so there are no "Couldn't open" toasts for it.

import { get, writable } from "svelte/store";
import { ideProjectsExist, ideRerootSessions } from "./api";
import { listConversationsBySource, saveConversation } from "./chat-store";
import { chatsChanged, forgetProject, hideProject, moveProjectMeta, rememberProject, unhideProject } from "./projects";

/** Folders known to be missing right now. */
export const missingProjects = writable<ReadonlySet<string>>(new Set());

export function isProjectMissing(root: string): boolean {
  return get(missingProjects).has(root);
}

export function markMissing(root: string): void {
  if (isProjectMissing(root)) return;
  missingProjects.update((s) => new Set([...s, root]));
}

export function markFound(root: string): void {
  if (!isProjectMissing(root)) return;
  missingProjects.update((s) => {
    const n = new Set(s);
    n.delete(root);
    return n;
  });
}

/** Check these folders (one request); an unreachable IDE server leaves what's known as it is. */
export async function checkProjects(roots: string[]): Promise<void> {
  const unique = [...new Set(roots.filter(Boolean))];
  if (unique.length === 0) return;
  let exists: Record<string, boolean>;
  try {
    exists = await ideProjectsExist(unique);
  } catch {
    return;
  }
  const now = new Set(get(missingProjects));
  let changed = false;
  for (const r of unique) {
    if (!(r in exists)) continue;
    const gone = exists[r] === false;
    if (gone !== now.has(r)) {
      changed = true;
      if (gone) now.add(r);
      else now.delete(r);
    }
  }
  if (changed) missingProjects.set(now);
}

/**
 * A missing folder was found somewhere else (Locate…, or cloned again): its coding chats, its
 * terminal sessions and its sidebar entry move to `to`. Returns how many chats moved.
 */
export async function relocateProject(from: string, to: string): Promise<number> {
  let moved = 0;
  if (from !== to) {
    for (const c of await listConversationsBySource("editor")) {
      if (c.projectRoot !== from) continue;
      c.projectRoot = to;
      await saveConversation(c);
      moved++;
    }
    // An older IDE server can't move sessions: the chats still move.
    await ideRerootSessions(from, to).catch(() => []);
    moveProjectMeta(from, to);
    forgetProject(from);
  }
  rememberProject(to);
  unhideProject(to);
  markFound(from);
  markFound(to);
  chatsChanged();
  return moved;
}

/**
 * Take a folder off the sidebar: its chats stay, under "Without a project"; its terminal sessions'
 * folder stays hidden.
 */
export async function removeProjectFromList(root: string): Promise<void> {
  for (const c of await listConversationsBySource("editor")) {
    if (c.projectRoot !== root) continue;
    delete c.projectRoot;
    await saveConversation(c);
  }
  forgetProject(root);
  hideProject(root);
  markFound(root);
  chatsChanged();
}
