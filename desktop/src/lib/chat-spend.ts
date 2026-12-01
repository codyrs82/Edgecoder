// What a chat turn tells the IDE server to name its spends by in the Wallet's Activity
// (docs/wallet-activity.md): the chat's title, or, when the account's chats are end-to-end encrypted
// (docs/chat-e2e.md), only that it is encrypted: the title never leaves this app then.

import { chatE2E } from "./chat-e2e-app";
import { chatSpendFields } from "./wallet-activity";

export function chatSpend(title: string | null | undefined): { chatTitle?: string; chatEncrypted?: true } {
  let e2eOn = false;
  try {
    e2eOn = chatE2E.status?.chatE2E === true;
  } catch {
    e2eOn = false;
  }
  return chatSpendFields(title, e2eOn);
}
