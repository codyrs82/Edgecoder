// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * "Using the EdgeCoder app": a short help block the chat's system prompt carries, so a question such
 * as "how do I change my model here?" is answered from the real app (the model picker under the
 * message box) instead of guessed or searched for (web results for "EdgeCoder" are other projects).
 *
 * One block per client, because the screens differ. Each is written from that client's UI code and
 * kept short (under ~250 tokens): small local models have short context windows.
 * - web: src/portal/pages/chat.ts (picker, Web toggle), layout.ts (sidebar, Settings)
 * - desktop: desktop/src/App.svelte (composer, TabSwitcher, Settings gear), components/ComputePicker.svelte,
 *   pages/Settings.svelte, pages/ComputeMarket.svelte
 * - ios: ios/EdgeCoderIOS/EdgeCoderIOS/Chat/ChatView.swift, ChatTabView.swift, ModelPickerSheet.swift,
 *   Shared/RootTabView.swift, Settings/SettingsView.swift. Its Swift copy is EdgeCoderAppHelp in
 *   Core/PortalChatClient.swift (the on-device model, Bluetooth). The App Store build never mentions host
 *   earnings, payouts or withdrawals (docs/ios-app-store-release.md), so neither does this.
 */

export type ChatClient = "web" | "desktop" | "ios";
export const CHAT_CLIENTS: readonly ChatClient[] = ["web", "desktop", "ios"];

/** The docs site named in the help (as src/portal/pages/seo.ts: DOCS_SITE_URL overrides it when it is https). */
export const DEFAULT_PUBLIC_DOCS_URL = "https://docs.edgecoder.io";
export const EDGECODER_DOCS_URL = docsUrlFrom(process.env.DOCS_SITE_URL);

/** An https DOCS_SITE_URL without its trailing slash, else the default. */
export function docsUrlFrom(raw: string | undefined): string {
  try {
    const u = new URL(String(raw ?? ""));
    if (u.protocol === "https:") return u.href.replace(/\/+$/, "");
  } catch {
    // unset or not a URL
  }
  return DEFAULT_PUBLIC_DOCS_URL;
}

const RULE = `Questions about EdgeCoder itself: answer from this; if unsure say so and point to the docs; don't invent settings, files or models. Don't web-search them (results for "EdgeCoder" are other projects).`;

const HELP: Record<ChatClient, string> = {
  ios: `--- Using the EdgeCoder app (you are its chat, on iPhone/iPad) ---
- Change the model: tap the model picker under the message box (shows "Auto"). Auto = your machines first (free), then the EdgeCoder network (cSats). Also: On This Device, Nearby Devices, My machines, EdgeCoder Network.
- Web: Auto (under the message box) searches when a question needs fresh info; its menu turns it off per chat.
- Chat | Code switch at the top. Code drives coding sessions on your computers.
- Tabs: Chat, Bits (your bots), Wallet (cSats balance; 1 cSat = 1 sat), Machines (your computers), Network (live map).
- cSats are real sats. A yellow badge appears only on a test network (test sats, no value).
- Settings (top-left menu, at the bottom): Chat (web default), Hosting (only while charging), Local Model, Bluetooth ("Use my nearby devices over Bluetooth when offline").`,
  desktop: `--- Using the EdgeCoder app (you are its chat, in the desktop app) ---
- Change the model: the model picker under the message box (shows "Auto"). Auto = your machines first (free), then the network's best fit (cSats); Auto "This computer only" is free. Also: This computer, My machines, Reserved, Network, Lead on your key.
- Web: Auto (under the message box) searches when a question needs fresh info; its menu turns it off per chat.
- Chat / Code switch at the top. Code opens a project with the editor and coding agent.
- Bits (your bots): left sidebar; New bit in the + menu.
- Settings: gear at the top right. Wallet (cSats balance; a yellow badge marks a test network), Compute (your machines), Models (download local models), General (web default; Bluetooth: "Use my nearby devices over Bluetooth when offline").`,
  web: `--- Using the EdgeCoder app (you are its chat, on the EdgeCoder website) ---
- Change the model: the model picker in the message box (shows "Auto", next to Web: Auto). Auto = your machines first (free), then the network's best fit (cSats). Also: My machines, Network, Reserved, EdgeCoder's free models.
- Web: Auto searches when a question needs fresh info; its menu turns it off per chat.
- Chat / Code switch at the top of the sidebar; Code lists coding sessions on your computers. Bits (your bots) are in the sidebar.
- Settings: gear by your profile. Wallet (cSats balance, buy cSats; a yellow badge marks a test network), Compute, Nodes (your machines), Install agent, General (web default).
- Bluetooth ("Use my nearby devices over Bluetooth when offline") is in the desktop and iPhone apps' Settings.`,
};

/** The help block for a client, ending with the docs link and the rule for questions about EdgeCoder. */
export function appHelpBlock(client: ChatClient): string {
  return `${HELP[client]}\nDocs: ${EDGECODER_DOCS_URL}\n${RULE}`;
}

/** "ios" / "desktop" / "web" from a request field, or null. */
export function parseChatClient(v: unknown): ChatClient | null {
  return typeof v === "string" && (CHAT_CLIENTS as readonly string[]).includes(v) ? (v as ChatClient) : null;
}

// --- Is a message a question about the EdgeCoder app itself? ---

const CODE_BLOCK = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;
const URL_RE = /\bhttps?:\/\/|\bwww\./i;
/** Names the app ("EdgeCoder", "Edge Coder", "edge-coder"). */
const NAMES_APP = /\bedge[\s-]?coder\b/i;
/** "this app", "the app", "here in", "in here". */
const THIS_APP = /\b(?:this|the) app\b|\bhere in\b|\bin here\b/i;
/** Things the app has. */
const APP_THINGS = /\b(?:models?|model picker|picker|settings?|csats?|bits?|machines?|hosting|mainnet|badge|bluetooth|web search|web: ?(?:auto|off)|chat|code (?:mode|view|tab)|wallet|balance|account|tabs?)\b/i;
/** Asking how to use it. */
const HOW = /\b(?:how (?:do|can|to|does|would)|where (?:is|are|do|can)|what (?:is|are|does)|can i|change|switch|turn (?:on|off)|enable|disable|set ?up|find)\b/i;
/** Asking to search, in so many words (then the user's ask wins). */
const ASKS_TO_SEARCH = /\b(?:search(?:ing)? (?:the )?(?:web|internet|online)|web search for|look (?:it |this |that )?up|google)\b/i;

/**
 * Whether a message asks about the EdgeCoder app itself: it names EdgeCoder, or it says "this app" /
 * "here in" and asks how to use one of the app's things (models, settings, cSats, bits, machines...).
 * Conservative: code is ignored, a message with a link or an explicit "search the web" is not one,
 * and neither is a long message (a pasted document that happens to mention EdgeCoder).
 */
export function isAboutEdgeCoderApp(message: string | null | undefined): boolean {
  const prose = String(message ?? "").replace(CODE_BLOCK, " ");
  if (!prose.trim() || prose.length > 600) return false;
  if (URL_RE.test(prose) || ASKS_TO_SEARCH.test(prose)) return false;
  if (NAMES_APP.test(prose)) return true;
  return THIS_APP.test(prose) && APP_THINGS.test(prose) && HOW.test(prose);
}

/**
 * The system prompt for a chat on a network model or one of your machines, which otherwise gets none
 * (src/portal/routes/chat.ts): who it is, and the client's help block.
 */
export function chatAppPrompt(client: ChatClient): string {
  return `You are EdgeCoder's chat assistant: helpful, direct and honest (say when you're unsure). You help with any topic, especially programming.\n\n${appHelpBlock(client)}`;
}

/**
 * Which app sent a portal chat: the request's `client`, else the iOS app by its user agent (URLSession
 * sends "CFNetwork"; builds before `client` existed), else the web chat.
 */
export function chatClientOf(bodyClient: unknown, userAgent: unknown): ChatClient {
  return parseChatClient(bodyClient) ?? (typeof userAgent === "string" && /\bCFNetwork\//.test(userAgent) ? "ios" : "web");
}
