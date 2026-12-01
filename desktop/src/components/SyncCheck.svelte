<script lang="ts">
  // Settings › Account: a read-only check that this app lists the account's bits, chats and Code
  // sessions exactly as the portal (the web, the iPhone) does (lib/sync-check.ts).
  import { fetchAccountBits, listBots, listCodeMachines, listLocalSessionIds, listPublishedSessions, portalSyncIndex } from "../lib/api";
  import { desktopDeviceId } from "../lib/account-bits";
  import { listConversations } from "../lib/chat-store";
  import { thisMacAgentId } from "../lib/network-enrollment";
  import { appLists, compareLists, portalLists, syncCheckLines, type MachinesAnswer } from "../lib/sync-check";

  let busy = $state(false);
  let lines = $state<string[]>([]);
  let ok = $state<boolean | null>(null);
  let error = $state("");

  async function check() {
    busy = true;
    error = "";
    try {
      const [account, index, code, localBits, published, allLocal, chats, agentId] = await Promise.all([
        fetchAccountBits(),
        portalSyncIndex(),
        listCodeMachines() as Promise<MachinesAnswer>,
        listBots().catch(() => []),
        listPublishedSessions().catch(() => []),
        listLocalSessionIds().catch(() => new Set<string>()),
        listConversations(),
        thisMacAgentId().catch(() => null),
      ]);
      const cloud = (await import("../lib/chat-cloud-app")).chatCloud;
      const other = (await cloud?.otherAccountIds(chats.map((c) => c.id)).catch(() => null)) ?? new Set<string>();
      const result = compareLists(
        portalLists(account, index, code),
        appLists({ localBits: localBits.map((b) => ({ id: b.id, name: b.name })), account, deviceId: desktopDeviceId(), chats, otherAccountChats: other, localSessions: published.map((s) => ({ id: s.id, title: s.title })), allLocalSessionIds: allLocal, code, thisAgentId: agentId }),
      );
      ok = result.inSync;
      lines = syncCheckLines(result);
    } catch {
      ok = null;
      lines = [];
      error = "Couldn't reach your account. Try again.";
    } finally {
      busy = false;
    }
  }
</script>

<div class="sp-row sync-row">
  <div class="sp-text">
    <span class="sp-title">Sync check</span>
    <span class="sp-desc">Compares this app with your account.</span>
  </div>
  <button onclick={check} disabled={busy}>{busy ? "Checking…" : "Check sync"}</button>
</div>
{#if lines.length || error}
  <div class="sp-row sync-result" role="status">
    {#if error}
      <p class="sp-err">{error}</p>
    {:else}
      <ul class:ok>
        {#each lines as line}<li>{line}</li>{/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  .sync-result ul {
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 13px;
    color: var(--yellow);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .sync-result ul.ok {
    color: var(--green);
  }
</style>
