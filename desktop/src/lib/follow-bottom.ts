// A conversation's scroll position (EditorChatPanel, ChatView, LiveSessionPanel). Opening a chat
// shows its latest messages, also when they load later or images and code blocks grow afterwards.
// While a reply streams the view stays at the bottom only if the reader was there (within 80 px);
// someone who scrolled up to read is left where they are, and the "Jump to latest" button shows
// (with a dot when something new arrived meanwhile).
//
// A reply that begins (replyStarted) is followed like any new content: to the bottom while the reader
// is there. Scrolling up stops it; scrolling back to the bottom (or Jump to latest) follows again.
// (followStep's reply anchor, "stop once the reply's start would leave the top", is no longer used:
// it stopped following a reader who was at the bottom.)

/** Within this many pixels of the bottom counts as at the bottom. */
export const NEAR_BOTTOM = 80;

export interface FollowState {
  /** At (or near) the bottom: new content keeps it there. */
  atBottom: boolean;
  /** Something new arrived while scrolled up. */
  unseen: boolean;
}

/** How far above the reply's start the view may sit: the reader's own message stays in view. */
export const REPLY_TOP_MARGIN = 12;
/** For a tall message of the reader's, the reply's start sits this far below the view's top. */
export const REPLY_START_ROOM = 120;

/**
 * Where a followed view should scroll next (pure, so it can be tested without layout).
 * `anchor`: the reader's message the reply answers, in the scroller's content coordinates, or null
 * when no reply is anchored (opening a chat, after Jump to latest). Returns the scrollTop to move to
 * (null: stay) and whether to keep following.
 */
export function followStep(s: {
  following: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  anchor: { top: number; bottom: number } | null;
}): { top: number | null; following: boolean } {
  if (!s.following) return { top: null, following: false };
  const bottom = Math.max(0, s.scrollHeight - s.clientHeight);
  if (!s.anchor) return { top: bottom, following: true };
  // The furthest down the view may go and still show the reply's start (and the message above it).
  const limit = Math.max(0, s.anchor.top - REPLY_TOP_MARGIN, s.anchor.bottom - REPLY_START_ROOM);
  if (bottom <= limit) return { top: bottom, following: true };
  // Following further would push the start off the top: stop at the limit, never scroll back up.
  return { top: s.scrollTop < limit ? limit : null, following: false };
}

export function distanceFromBottom(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

const frame = (fn: () => void): number =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : (setTimeout(fn, 16) as unknown as number);

export interface Follower {
  /** The Svelte action for the scroll container (`use:follower.action`). */
  action: (node: HTMLElement) => { destroy: () => void };
  /** A conversation was opened or switched to: go to its bottom and stay there while it renders. */
  reset: () => void;
  /** New content (a message, a streamed chunk): follow it when at the bottom, else mark it unseen. */
  contentChanged: () => void;
  /** The "Jump to latest" button: scroll smoothly to the bottom and follow from there. */
  jump: () => void;
  /**
   * A reply to the reader's message began (call right after reset() on send): follow it only while
   * its start stays in view. `anchorSelector` finds the reader's messages in the scroller (the last
   * one is the anchor).
   */
  replyStarted: (anchorSelector?: string) => void;
}

const reducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createFollower(onChange: (s: FollowState) => void): Follower {
  let node: HTMLElement | null = null;
  let pinned = true;
  let unseen = false;
  let lastTop = 0;
  let lastHeight = 0;
  let pending = 0;
  // Frames left in which a pinned view is put back at the bottom (a chat still loading and laying out).
  let settle = 0;
  let reported: FollowState | null = null;
  // The reply being read from its start: the selector for the reader's messages, or null.
  let anchorSel: string | null = null;

  /** The anchor's box in content coordinates; null without one, or before layout (no size yet). */
  const anchorBox = (): { top: number; bottom: number } | null => {
    if (!node || !anchorSel) return null;
    const all = node.querySelectorAll<HTMLElement>(anchorSel);
    const el = all[all.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.height) return null;
    const top = r.top - node.getBoundingClientRect().top + node.scrollTop;
    return { top, bottom: top + r.height };
  };

  const report = () => {
    const s = { atBottom: pinned, unseen };
    if (reported && reported.atBottom === s.atBottom && reported.unseen === s.unseen) return;
    reported = s;
    onChange(s);
  };
  const toBottom = (smooth = false) => {
    if (!node) return;
    if (smooth && typeof node.scrollTo === "function") node.scrollTo({ top: node.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" });
    else {
      node.scrollTop = node.scrollHeight;
      // Our own move is not the reader scrolling (a smooth one only ever moves down).
      lastTop = node.scrollTop;
    }
    lastHeight = node.scrollHeight;
  };
  /** One step of following: to the bottom, or (with a reply anchored) no further than its start allows. */
  const follow = () => {
    if (!node) return;
    const step = followStep({ following: pinned, scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, anchor: anchorBox() });
    if (!step.following) {
      // Stopped for this reply: the reader reads from the start; Jump to latest shows.
      pinned = false;
      settle = 0;
      if (step.top !== null) {
        node.scrollTop = step.top;
        lastTop = node.scrollTop;
      }
      lastHeight = node.scrollHeight;
      unseen = true;
      report();
      return;
    }
    toBottom();
  };
  const schedule = () => {
    if (pending) return;
    pending = frame(() => {
      pending = 0;
      if (!pinned) return;
      follow();
      if (pinned && settle > 0) {
        settle--;
        schedule();
      }
    });
  };
  const onScroll = () => {
    if (!node) return;
    const top = node.scrollTop;
    const movedUp = top < lastTop - 1;
    lastTop = top;
    if (distanceFromBottom(node) <= NEAR_BOTTOM) {
      // Back at the bottom by hand: follow again (still only while the reply's start shows).
      if (!pinned) schedule();
      pinned = true;
      unseen = false;
    } else if (movedUp) {
      // The reader scrolled up (a smooth jump only ever moves down): stop following.
      pinned = false;
      settle = 0;
    }
    report();
  };
  const onGrow = () => {
    if (!node || node.scrollHeight === lastHeight) return;
    if (pinned) schedule();
    else lastHeight = node.scrollHeight;
  };

  return {
    action(el: HTMLElement) {
      node = el;
      lastTop = el.scrollTop;
      lastHeight = el.scrollHeight;
      el.addEventListener("scroll", onScroll, { passive: true });
      // Images (and other media) finishing loading change the height without a DOM change.
      el.addEventListener("load", onGrow, true);
      const mo = typeof MutationObserver === "function" ? new MutationObserver(onGrow) : null;
      mo?.observe(el, { childList: true, subtree: true, characterData: true });
      const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onGrow) : null;
      ro?.observe(el);
      if (pinned) schedule();
      return {
        destroy() {
          el.removeEventListener("scroll", onScroll);
          el.removeEventListener("load", onGrow, true);
          mo?.disconnect();
          ro?.disconnect();
          if (node === el) node = null;
        },
      };
    },
    reset() {
      anchorSel = null;
      pinned = true;
      unseen = false;
      settle = 4;
      toBottom();
      schedule();
      report();
    },
    contentChanged() {
      if (pinned) schedule();
      else if (!unseen) {
        unseen = true;
        report();
      }
    },
    jump() {
      anchorSel = null;
      pinned = true;
      unseen = false;
      toBottom(true);
      report();
    },
    replyStarted(_anchorSelector = ".message.user") {
      // Follow the reply to the bottom while the reader is there (no anchor: see the note at the top).
      anchorSel = null;
      schedule();
    },
  };
}
