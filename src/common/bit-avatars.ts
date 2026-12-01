// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Bits avatars' ids, stored as a bit's `avatarShape`. The designs live in the desktop app
 * (desktop/src/lib/bit-avatars.ts, the same ids in the same order: tests/portal/bits-assets.test.ts
 * checks); the portal serves them as files from src/portal/assets/bits/ (scripts/gen-bits-assets.ts).
 */
export const BIT_AVATAR_IDS = ["coin", "bolt", "stack", "chain", "miner", "node", "pill", "vault", "moon", "key", "hash", "jar"] as const;
export type BitAvatarId = (typeof BIT_AVATAR_IDS)[number];
/** The shapes from before Bits (drawn in the bit's color). A bit with none set shows one of these. */
export const CLASSIC_AVATAR_SHAPES = ["robot", "orb", "hex", "block"] as const;
/** Every avatarShape a bit may have. */
export const ALL_AVATAR_SHAPES = [...BIT_AVATAR_IDS, ...CLASSIC_AVATAR_SHAPES] as const;
export type AvatarShapeId = (typeof ALL_AVATAR_SHAPES)[number];

/** A random Bits avatar for a new bit (existing bits keep theirs). */
export function randomBitAvatarId(rand: () => number = Math.random): BitAvatarId {
  return BIT_AVATAR_IDS[Math.floor(rand() * BIT_AVATAR_IDS.length) % BIT_AVATAR_IDS.length];
}

/** The palette new bits get a colour from (desktop/src/lib/bot-avatar.ts AVATAR_COLORS). */
export const BIT_AVATAR_COLORS = ["#e5484d", "#f76b15", "#ffc53d", "#46a758", "#12a594", "#0090ff", "#6e56cf", "#d6409f"] as const;

/**
 * A classic bit character's face (eyes, pupils, the visor and its ink): the same fixed colours on
 * every theme as the desktop's BotAvatar.svelte, drawn over the bit's own colour, never the page.
 */
export const BIT_FACE_COLORS = { eye: "#fff", pupil: "#1d1d1f", darkInk: "#1d1d1f", lightInk: "#ffffff" } as const;

/** A small stable hash of a bit's name (FNV-1a; desktop/src/lib/bot-avatar.ts nameHash). */
export function bitNameHash(name: string): number {
  let h = 0x811c9dc5;
  for (const ch of name.trim().toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * The avatar a bit shows on every app: its own shape and colour, or (unset) the ones the desktop app
 * has always drawn for it from its name (shapeFor / colorFromName there). Sent with every bit, so the
 * web and the iPhone draw the same character as the Mac, never a letter.
 */
export function resolvedBitAvatar(bit: { name: string; avatarShape?: unknown; color?: unknown }): { avatarShape: AvatarShapeId; color: string } {
  const shape =
    typeof bit.avatarShape === "string" && (ALL_AVATAR_SHAPES as readonly string[]).includes(bit.avatarShape)
      ? (bit.avatarShape as AvatarShapeId)
      : CLASSIC_AVATAR_SHAPES[bitNameHash(bit.name) % CLASSIC_AVATAR_SHAPES.length];
  const color = typeof bit.color === "string" && /^#[0-9A-Fa-f]{6}$/.test(bit.color) ? bit.color : BIT_AVATAR_COLORS[(bitNameHash(bit.name) >>> 3) % BIT_AVATAR_COLORS.length];
  return { avatarShape: shape, color };
}

/**
 * A bit's line or summary without the raw "(Files used so far (exact paths, use these): …)" note a
 * failed model call leaves at the end of its reply (src/apps/ide/context-budget.ts): never shown.
 */
export function withoutPathsNote(text: string): string {
  const i = text.search(/\(?Files used so far\b/);
  return (i < 0 ? text : text.slice(0, i)).replace(/\s+$/, "");
}
