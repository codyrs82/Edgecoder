// The app's one ChatE2E (chat-e2e.ts, docs/chat-e2e.md), wired to the portal and to IndexedDB.
// Hidden and unused unless chatE2EAvailable(): a build with VITE_CHAT_E2E=1, or the dev switch
// localStorage["edgecoder-dev-chat-e2e"] = "1". Off by default.
import { openDB, type IDBPDatabase } from "idb";
import { portalE2EApi } from "./api";
import { ChatE2E, type E2ELocalState } from "./chat-e2e";

export const CHAT_E2E_DEV_FLAG = "edgecoder-dev-chat-e2e";

/** Whether this build shows end-to-end encryption at all (off by default while the design is reviewed). */
export function chatE2EAvailable(): boolean {
  if (import.meta.env?.VITE_CHAT_E2E === "1") return true;
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(CHAT_E2E_DEV_FLAG) === "1";
  } catch {
    return false;
  }
}

// This device's key pair, per account. The private key is a non-extractable CryptoKey: IndexedDB
// keeps it by structured clone, and no script (this app's included) can read its bytes.
const DB_NAME = "edgecoder-chat-e2e";
const STORE = "device";
let db: Promise<IDBPDatabase> | null = null;
const getDb = () => (db ??= openDB(DB_NAME, 1, { upgrade(d) { d.createObjectStore(STORE, { keyPath: "userId" }); } }));

function deviceLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const os = /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows PC" : /Linux/.test(ua) ? "Linux PC" : "computer";
  return `EdgeCoder desktop (${os})`;
}

export const chatE2E = new ChatE2E({
  api: portalE2EApi,
  store: {
    load: async (userId) => (await getDb()).get(STORE, userId) as Promise<E2ELocalState | undefined>,
    // Not JSON: the CryptoKey must go in as itself.
    save: async (s) => { await (await getDb()).put(STORE, { ...s, trusted: { ...s.trusted }, ...(s.expect ? { expect: { ...s.expect } } : {}) }); },
  },
  label: deviceLabel,
});
