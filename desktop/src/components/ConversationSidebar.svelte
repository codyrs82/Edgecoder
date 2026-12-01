<script lang="ts">
  import {
    listConversationsBySource,
    deleteConversation,
    renameConversation,
  } from "../lib/chat-store";
  import {
    portalDeleteConversation,
    portalRenameConversation,
  } from "../lib/api";
  import type { Conversation } from "../lib/types";
  import type { AuthUser } from "../lib/api";
  import { SquarePen, Search, Cpu, Plug, LayoutDashboard, Laptop, Server, Cloud, Plus, X, EllipsisVertical, Pencil, Trash2, Archive, ArchiveRestore } from "@lucide/svelte";
  import { bots, cloudBots, remoteBits } from "../lib/bots-store";
  import { botStatusLine, type Bot, type BotStatus } from "../lib/bots";
  import { botRowTime, cloudLine, cloudRowTime, type RemoteBit } from "../lib/account-bits";
  import { colorFromName } from "../lib/bot-avatar";
  import type { CloudBotSummary } from "../lib/api";
  import { open as openUrl } from "@tauri-apps/plugin-shell";
  // The account sync (chat-cloud-app.ts) loads on first use: the sidebar renders without it.
  const chatCloudApp = () => import("../lib/chat-cloud-app");
  import BotAvatar from "./BotAvatar.svelte";
  import InboxRow from "./sleek/InboxRow.svelte";
  import IconButton from "./sleek/IconButton.svelte";
  import { inboxTime } from "../lib/format";
  import BitsMark from "./BitsMark.svelte";
  import { parseChoice } from "../lib/compute-choice";
  import ProfileMenu from "./ProfileMenu.svelte";
  import { menu } from "../lib/menu";
  import { notify } from "../lib/toast";
  import { tick, type Snippet } from "svelte";
  import { chatListVersion } from "../lib/projects";

  interface Props {
    open: boolean;
    onClose: () => void;
    onSelectConversation: (id: string) => void;
    onNewChat: () => void;
    activeConversationId: string | null;
    /** Render as inline panel instead of fixed overlay */
    inline?: boolean;
    /** Signed-in user: shows the profile row and its menu at the bottom. */
    user?: AuthUser;
    onOpenSettings?: (section?: string) => void;
    onLogout?: () => void;
    /** Persistent bots: shown in their own section when these are set. */
    onSelectBot?: (id: string) => void;
    onNewBot?: () => void;
    activeBotId?: string | null;
    /** Cloud bots (they run on EdgeCoder's servers): read and message only here. */
    onSelectCloudBot?: (id: string) => void;
    activeCloudBotId?: string | null;
    /** Above New chat: the Chat / Code switch while this sidebar is showing (App.svelte). */
    top?: Snippet;
  }

  let { open, onClose, onSelectConversation, onNewChat, activeConversationId, inline = false, user, onOpenSettings, onLogout, onSelectBot, onNewBot, activeBotId = null, onSelectCloudBot, activeCloudBotId = null, top }: Props = $props();

  let searchOpen = $state(false);
  let searchEl: HTMLInputElement | undefined = $state();

  /** Today / Yesterday / Previous 7 days / Older, newest first. */
  let groups = $derived.by(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const t0 = startOfToday.getTime();
    const day = 86_400_000;
    const out: Array<{ label: string; items: Conversation[] }> = [
      { label: "Today", items: [] },
      { label: "Yesterday", items: [] },
      { label: "Previous 7 days", items: [] },
      { label: "Older", items: [] },
    ];
    for (const c of filtered) {
      const at = new Date(c.updatedAt).getTime();
      out[at >= t0 ? 0 : at >= t0 - day ? 1 : at >= t0 - 7 * day ? 2 : 3].items.push(c);
    }
    return out.filter((g) => g.items.length);
  });

  function ranOnText(c: Conversation): string {
    if (c.origin === "web" && !c.selectedModel) return "From your account (made on the web or your phone)";
    const w = parseChoice(c.selectedModel).where;
    return w === "mine" ? "Ran on your machines" : w === "anywhere" ? "Auto: cheapest place for each request" : w === "network" || w === "reserved" ? "Ran on network compute" : "Ran on this computer";
  }

  function toggleSearch() {
    searchOpen = !searchOpen;
    if (searchOpen) queueMicrotask(() => searchEl?.focus());
    else searchQuery = "";
  }

  let conversations: Conversation[] = $state([]);
  let searchQuery = $state("");
  let loading = $state(false);
  let menuOpenId: string | null = $state(null);
  let renamingId: string | null = $state(null);
  let renameValue = $state("");
  let confirmDeleteId: string | null = $state(null);
  /** The kebab button that opened the menu; focus goes back to it when the menu closes (#161). */
  let menuTrigger: HTMLElement | null = $state.raw(null);
  let listEl: HTMLDivElement | undefined = $state();

  /** "Archived chats": the list shows archived chats instead (the web's same toggle). */
  let showArchived = $state(false);
  let archivedCount = $derived(conversations.filter((c) => c.archived).length);

  let filtered = $derived.by(() => {
    const shown = conversations.filter((c) => !!c.archived === showArchived);
    if (!searchQuery.trim()) return shown;
    const q = searchQuery.toLowerCase();
    return shown.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.messages.some((m) => m.content.toLowerCase().includes(q)),
    );
  });

  $effect(() => {
    if (open) {
      loadConversations();
      // Your account's chats (made on the web or the phone, renamed, archived or deleted elsewhere):
      // pulled now and every minute while the list shows; the list reloads on chatListVersion.
      const pull = () => void chatCloudApp().then((m) => m.refreshChatList()).catch(() => {});
      pull();
      const t = setInterval(pull, 60_000);
      return () => clearInterval(t);
    } else {
      // Reset state when closing
      searchQuery = "";
      menuOpenId = null;
      renamingId = null;
      confirmDeleteId = null;
    }
  });

  // Chats pulled from your account (chat-cloud.ts) show without reopening the list.
  let seenVersion = -1;
  $effect(() => {
    const v = $chatListVersion;
    if (seenVersion >= 0 && v !== seenVersion && open && !loading) {
      void listConversationsBySource("chat").then((c) => (conversations = c)).catch(() => {});
    }
    seenVersion = v;
  });

  async function loadConversations() {
    loading = true;
    try {
      conversations = await listConversationsBySource("chat");
    } catch {
      conversations = [];
    } finally {
      loading = false;
    }
  }

  function formatRelativeTime(timestamp: number): string {
    const now = Date.now();
    const diff = now - timestamp;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return "Just now";
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days === 1) return "Yesterday";
    if (days < 7) return `${days}d ago`;
    const date = new Date(timestamp);
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }


  function handleSelect(id: string) {
    if (renamingId) return;
    onSelectConversation(id);
    if (!inline) onClose();
  }

  async function handleDelete(id: string) {
    // First click: show confirmation (keep menu open)
    if (confirmDeleteId !== id) {
      confirmDeleteId = id;
      return;
    }
    // Second click: actually delete
    confirmDeleteId = null;
    menuOpenId = null;
    menuTrigger = null;
    const convo = conversations.find((c) => c.id === id);
    // Delete from portal if synced
    try {
      await deleteConversation(id);
    } catch (err) {
      notify(`Couldn't delete "${convo?.title ?? "this chat"}": ${(err as Error).message}`, "error");
      return;
    }
    if (convo?.portalConversationId) {
      portalDeleteConversation(convo.portalConversationId).catch(() => {});
    }
    conversations = conversations.filter((c) => c.id !== id);
    // The open chat: start a new one (the deleted chat can't save itself back).
    if (id === activeConversationId) onNewChat();
  }

  /** Archive (or restore) here and on your account; the row moves to the other list. */
  async function handleArchive(convo: Conversation) {
    const archived = !convo.archived;
    closeMenu(false);
    conversations = conversations.map((c) => (c.id === convo.id ? { ...c, archived } : c));
    try {
      await (await chatCloudApp()).archiveChat(convo.id, archived);
    } catch (err) {
      notify(`Couldn't ${archived ? "archive" : "restore"} "${convo.title}": ${(err as Error).message}`, "error");
    }
  }

  /** Bits in one list, newest first (the web's sidebar sorts the same way): this Mac's, cloud, and other machines'. */
  type BitRow =
    | { kind: "local"; at?: number; bot: Bot }
    | { kind: "cloud"; at?: number; bot: CloudBotSummary }
    | { kind: "remote"; at?: number; bot: RemoteBit };
  let bitRows = $derived.by((): BitRow[] => {
    const rows: BitRow[] = [
      ...$bots.map((bot): BitRow => ({ kind: "local", at: botRowTime(bot), bot })),
      ...(onSelectCloudBot ? $cloudBots.map((bot): BitRow => ({ kind: "cloud", at: cloudRowTime(bot), bot })) : []),
      ...$remoteBits.map((bot): BitRow => ({ kind: "remote", at: bot.atMs, bot })),
    ];
    return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  });
  const KNOWN_STATUS = new Set(["idle", "running", "needs_approval", "paused", "over_budget", "out_of_csats", "waiting_network", "error", "needs_folder"]);
  const asStatus = (s: string): BotStatus => (KNOWN_STATUS.has(s) ? (s as BotStatus) : "idle");

  /** Focus the row's "open conversation" button once it is rendered again. */
  async function focusRow(id: string) {
    await tick();
    const rows = listEl?.querySelectorAll<HTMLElement>("[data-convo-id]") ?? [];
    Array.from(rows).find((el) => el.dataset.convoId === id)?.focus();
  }

  function startRename(convo: Conversation) {
    menuOpenId = null;
    menuTrigger = null;
    renamingId = convo.id;
    renameValue = convo.title;
  }

  async function commitRename() {
    const id = renamingId;
    if (renamingId && renameValue.trim()) {
      const trimmed = renameValue.trim();
      await renameConversation(renamingId, trimmed);
      const idx = conversations.findIndex((c) => c.id === renamingId);
      if (idx !== -1) {
        // Also rename on portal if synced
        if (conversations[idx].portalConversationId) {
          portalRenameConversation(
            conversations[idx].portalConversationId!,
            trimmed,
          ).catch(() => {});
        }
        conversations[idx].title = trimmed;
        conversations[idx].updatedAt = Date.now();
      }
    }
    renamingId = null;
    renameValue = "";
    if (id && listEl?.contains(document.activeElement)) void focusRow(id);
  }

  function handleRenameKeydown(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      commitRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      const id = renamingId;
      renamingId = null;
      renameValue = "";
      if (id) void focusRow(id);
    }
  }

  function handleBackdropClick() {
    if (menuOpenId) {
      closeMenu(false);
    } else {
      onClose();
    }
  }

  function handleNewChat() {
    onNewChat();
    if (!inline) onClose();
  }

  // #25: Escape closes the open menu, then the drawer. Each conversation row is a real
  // <button> (#161), so Enter/Space need no extra handling.
  function handleSidebarKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape" || renamingId) return;
    if (menuOpenId) {
      closeMenu(true);
      e.stopPropagation();
    } else if (!inline && open) {
      onClose?.();
    }
  }

  function toggleMenu(e: MouseEvent, id: string) {
    confirmDeleteId = null;
    if (menuOpenId === id) {
      closeMenu(true);
      return;
    }
    menuTrigger = e.currentTarget as HTMLElement;
    menuOpenId = id;
  }

  /** #161: close the row menu; Escape (and the trigger's own toggle) put focus back on the trigger. */
  function closeMenu(returnFocus: boolean) {
    const trigger = menuTrigger;
    menuOpenId = null;
    confirmDeleteId = null;
    menuTrigger = null;
    if (returnFocus && trigger) void tick().then(() => trigger.focus());
  }
</script>

{#if !inline && open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="backdrop" onclick={handleBackdropClick}></div>
{/if}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="sidebar" class:open class:inline onkeydown={handleSidebarKeydown}>
  {#if !inline}
    <div class="sidebar-header">
      <h2 class="sidebar-title">History</h2>
      <button class="close-btn" type="button" onclick={onClose} title="Close" aria-label="Close history">
        <X size={18} />
      </button>
    </div>
  {/if}

  {@render top?.()}
  <nav class="side-nav" aria-label="Chat">
    <button class="nav-row primary" onclick={handleNewChat}><SquarePen size={16} /> New chat</button>
    <button class="nav-row" onclick={toggleSearch} aria-expanded={searchOpen}><Search size={16} /> Search</button>
    {#if onOpenSettings}
      <!-- The web's sidebar has the same three, in this order (src/portal/pages/layout.ts); its Reviews has no page here. -->
      <button class="nav-row" onclick={() => onOpenSettings?.("compute")}><Cpu size={16} /> Compute</button>
      <button class="nav-row" onclick={() => onOpenSettings?.("connect")}><Plug size={16} /> Connect your tools</button>
      <button class="nav-row" onclick={() => onOpenSettings?.("dashboard")}><LayoutDashboard size={16} /> Overview</button>
    {/if}
  </nav>

  {#if onSelectBot}
    <div class="bots-section" aria-label="Bits">
      <div class="group-label bots-label">
        <span class="bits-title"><BitsMark size={14} /> Bits</span>
        {#if onNewBot}<IconButton class="bots-add" size="sm" variant="raised" label="New bit" onclick={onNewBot}><Plus size={14} /></IconButton>{/if}
      </div>
      {#if bitRows.length === 0}
        {#if onNewBot}<button class="bot-row empty-bot" type="button" onclick={onNewBot}>Create a bit that owns a job</button>{/if}
      {:else}
        <!-- One row style for every bit, the same as the web's sidebar: name · role, time, one line, a Cloud pill for cloud bits. -->
        {#each bitRows as row (`${row.kind}:${row.bot.id}`)}
          {@const at = row.at}
          {#if row.kind === "local"}
            {@const bot = row.bot}
            <InboxRow
              name={bot.name}
              role={bot.role}
              preview={botStatusLine(bot)}
              previewClass="bot-status"
              warn={bot.status === "needs_approval" || bot.status === "over_budget" || bot.status === "out_of_csats" || bot.status === "needs_folder" || !!bot.stuck}
              time={at ? inboxTime(at) : undefined}
              timeTitle={at ? new Date(at).toLocaleString() : undefined}
              active={bot.id === activeBotId}
              tip="{bot.name}{bot.role ? ` · ${bot.role}` : ''}: {botStatusLine(bot)}"
              onclick={() => { onSelectBot?.(bot.id); if (!inline) onClose(); }}
            >
              {#snippet avatar()}<BotAvatar name={bot.name} color={bot.color} shape={bot.avatarShape} status={bot.status} size={40} decorative />{/snippet}
            </InboxRow>
          {:else if row.kind === "cloud"}
            {@const bot = row.bot}
            <InboxRow
              name={bot.name}
              role={bot.role}
              preview={cloudLine(bot)}
              previewClass="bot-status"
              time={at ? inboxTime(at) : undefined}
              timeTitle={at ? new Date(at).toLocaleString() : undefined}
              active={bot.id === activeCloudBotId}
              tip="{bot.name}{bot.role ? ` · ${bot.role}` : ''}: runs in the cloud · {cloudLine(bot)}"
              onclick={() => { onSelectCloudBot?.(bot.id); if (!inline) onClose(); }}
            >
              {#snippet avatar()}<BotAvatar name={bot.name} color={bot.color} shape={bot.avatarShape} status={bot.status === "running" ? "running" : bot.status === "error" ? "error" : "idle"} size={40} decorative />{/snippet}
              {#snippet tag()}<span class="cloud-chip">Cloud</span>{/snippet}
            </InboxRow>
          {:else}
            {@const bot = row.bot}
            {@const line = `On ${bot.machineName} · ${bot.statusLine || "Idle"}`}
            <InboxRow
              name={bot.name}
              role={bot.role}
              preview={line}
              previewClass="bot-status"
              warn={bot.status === "needs_approval" || bot.status === "over_budget" || bot.status === "out_of_csats" || bot.status === "needs_folder"}
              time={at ? inboxTime(at) : undefined}
              timeTitle={at ? new Date(at).toLocaleString() : undefined}
              tip="{bot.name}{bot.role ? ` · ${bot.role}` : ''}: {line} (opens on the web)"
              onclick={() => void openUrl(bot.href).catch(() => {})}
            >
              {#snippet avatar()}<BotAvatar name={bot.name} color={bot.color ?? colorFromName(bot.name)} shape={bot.avatarShape} status={asStatus(bot.status)} size={40} decorative />{/snippet}
            </InboxRow>
          {/if}
        {/each}
      {/if}
    </div>
  {/if}

  {#if searchOpen || !inline}
  <div class="search-wrapper">
    <span class="search-icon" aria-hidden="true"><Search size={14} /></span>
    <input
      class="search-input"
      type="text"
      placeholder="Search conversations..."
      aria-label="Search conversations"
      bind:this={searchEl}
      bind:value={searchQuery}
      onkeydown={(e) => { if (e.key === "Escape") toggleSearch(); }}
    />
  </div>
  {/if}

  <div class="conversation-list" bind:this={listEl}>
    {#if showArchived}
      <button class="archive-toggle" type="button" onclick={() => (showArchived = false)}>← Back to chats</button>
    {/if}
    {#if loading}
      <div class="empty-state">Loading...</div>
    {:else if filtered.length === 0}
      <div class="empty-state">
        {#if searchQuery}
          No conversations match "{searchQuery}"
        {:else if showArchived}
          No archived chats
        {:else}
          No conversations yet. Start a new chat!
        {/if}
      </div>
    {:else}
      {#each groups as group (group.label)}
      <div class="group-label">{group.label}</div>
      {#each group.items as convo (convo.id)}
        {@const where = convo.origin === "web" && !convo.selectedModel ? "network" : parseChoice(convo.selectedModel).where}
        <!-- #161: the row is a plain container; "open" and "more options" are sibling buttons. -->
        <div class="conversation-item" class:active={convo.id === activeConversationId}>
          {#if renamingId === convo.id}
            <div class="convo-content">
              <!-- svelte-ignore a11y_autofocus -->
              <input
                class="rename-input"
                type="text"
                aria-label="Rename conversation"
                bind:value={renameValue}
                onkeydown={handleRenameKeydown}
                onblur={commitRename}
                autofocus
              />
            </div>
          {:else}
            <button
              class="convo-select"
              type="button"
              data-convo-id={convo.id}
              aria-current={convo.id === activeConversationId ? "true" : undefined}
              title="{convo.title} · {formatRelativeTime(convo.updatedAt)}"
              onclick={() => handleSelect(convo.id)}
            >
              <span class="convo-title">{convo.title}</span>
              <span class="ran-on" title={ranOnText(convo)}>
                {#if where === "mine"}<Server size={13} aria-hidden="true" />{:else if ["network", "reserved", "anywhere"].includes(where)}<Cloud size={13} aria-hidden="true" />{:else}<Laptop size={13} aria-hidden="true" />{/if}
                <span class="visually-hidden">{ranOnText(convo)}</span>
              </span>
            </button>
          {/if}
          <div class="convo-actions">
            <button
              class="kebab-btn"
              type="button"
              onclick={(e) => toggleMenu(e, convo.id)}
              title="More options"
              aria-label="More options for {convo.title}"
              aria-haspopup="menu"
              aria-expanded={menuOpenId === convo.id}
              aria-controls={menuOpenId === convo.id ? `convo-menu-${convo.id}` : undefined}
            >
              <EllipsisVertical size={14} />
            </button>
            {#if menuOpenId === convo.id}
              <div
                class="context-menu"
                id="convo-menu-{convo.id}"
                role="menu"
                tabindex="-1"
                aria-label="Options for {convo.title}"
                use:menu={{ onClose: closeMenu, trigger: menuTrigger }}
              >
                <button class="context-menu-item" type="button" role="menuitem" tabindex="-1" onclick={() => startRename(convo)}>
                  <Pencil size={14} />
                  Rename
                </button>
                <button class="context-menu-item" type="button" role="menuitem" tabindex="-1" onclick={() => handleArchive(convo)}>
                  {#if convo.archived}<ArchiveRestore size={14} /> Restore{:else}<Archive size={14} /> Archive{/if}
                </button>
                <button class="context-menu-item delete" type="button" role="menuitem" tabindex="-1" onclick={() => handleDelete(convo.id)}>
                  <Trash2 size={14} />
                  {confirmDeleteId === convo.id ? "Confirm delete?" : "Delete"}
                </button>
              </div>
            {/if}
          </div>
        </div>
      {/each}
      {/each}
    {/if}
    {#if !showArchived && !loading}
      <!-- The web's "Archived chats" (always there, as on the web). -->
      <button class="archive-toggle" type="button" onclick={() => (showArchived = true)} title={archivedCount ? `${archivedCount} archived` : undefined}>Archived chats</button>
    {/if}
  </div>

  {#if user && onOpenSettings && onLogout}
    <ProfileMenu {user} {onOpenSettings} {onLogout} />
  {/if}
</div>

<style>
  .archive-toggle {
    display: block;
    width: calc(100% - 16px);
    margin: 6px 8px 0;
    padding: 6px 12px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: var(--fs-xs);
    text-align: left;
    cursor: pointer;
  }
  .archive-toggle:hover,
  .archive-toggle:focus-visible {
    background: var(--bg-surface);
    color: var(--text-primary);
  }
  .cloud-chip {
    font-size: 10px;
    font-weight: 600;
    padding: 0 5px;
    margin-right: 4px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
  }
  .bots-section {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    max-height: 40vh;
    overflow-y: auto;
    padding: 0 8px 4px;
  }
  .bots-label {
    display: flex;
    align-items: center;
    padding-left: 4px !important;
    padding-right: 2px !important;
  }
  .bots-label :global(.bots-add) {
    margin-left: auto;
  }
  .bot-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: none;
    border-radius: var(--radius-md);
    background: none;
    color: var(--text-primary);
    cursor: pointer;
    text-align: left;
    min-width: 0;
  }
  .bot-row:hover {
    background: var(--bg-surface);
  }
  .bot-row.empty-bot {
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  .side-nav {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 8px 8px 4px;
  }
  .nav-row {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 36px;
    padding: 0 12px;
    border: none;
    border-radius: 12px;
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: var(--fs-base);
    cursor: pointer;
    text-align: left;
  }
  .nav-row:hover,
  .nav-row[aria-expanded="true"] {
    background: var(--bg-surface);
    color: var(--text-primary);
  }
  .nav-row.primary {
    color: var(--text-primary);
  }
  .ran-on {
    display: inline-flex;
    color: var(--text-muted);
  }
  .conversation-item:hover .ran-on,
  .conversation-item:focus-within .ran-on {
    display: none;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  .group-label {
    padding: 16px 12px 6px;
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--text-muted);
  }
  .backdrop {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    z-index: 99;
    animation: fadeIn 200ms ease-out;
  }

  @keyframes fadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .sidebar {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    width: 320px;
    max-width: 90vw;
    background: var(--bg-surface);
    border-left: 0.5px solid var(--border-strong);
    z-index: 100;
    display: flex;
    flex-direction: column;
    transform: translateX(100%);
    transition: transform 250ms cubic-bezier(0.4, 0, 0.2, 1);
    box-shadow: var(--shadow-lg);
  }

  .sidebar.open {
    transform: translateX(0);
  }

  .sidebar.inline {
    position: static;
    height: 100%;
    transform: none;
    width: 100%;
    max-width: none;
    border-left: none;
    box-shadow: none;
    background: var(--bg-base);
  }

  .sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px;
    border-bottom: 0.5px solid var(--border);
    flex-shrink: 0;
  }

  .sidebar-title {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .close-btn {
    width: 32px;
    height: 32px;
    border: none;
    background: none;
    color: var(--text-secondary);
    cursor: pointer;
    border-radius: var(--radius-sm);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.15s;
  }

  .close-btn:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }




  .search-wrapper {
    position: relative;
    padding: 12px 16px;
    flex-shrink: 0;
  }

  .search-icon {
    display: flex;
    position: absolute;
    left: 28px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--text-muted);
    pointer-events: none;
  }

  .search-input {
    width: 100%;
    padding: 8px 12px 8px 34px;
    border: 1px solid var(--border-control);
    background: var(--bg-input);
    color: var(--text-primary);
    border-radius: var(--radius-sm);
    font-size: 13px;
    outline: none;
    transition: border-color 0.15s;
  }

  .search-input::placeholder {
    color: var(--text-muted);
  }

  .search-input:focus {
    border-color: var(--accent);
  }

  .conversation-list {
    flex: 1;
    overflow-y: auto;
    padding: 4px 0;
  }

  .empty-state {
    padding: 32px 16px;
    text-align: center;
    color: var(--text-muted);
    font-size: 13px;
    line-height: 1.6;
  }

  .conversation-item {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: 0 8px;
    min-height: 36px;
    padding: 2px 4px 2px 12px;
    border-radius: 12px;
    cursor: pointer;
    transition: background 0.15s;
    position: relative;
  }

  .conversation-item:hover {
    background: var(--bg-surface);
  }

  .conversation-item.active {
    background: var(--bg-elevated);
  }

  .conversation-item.active .convo-title {
    color: var(--text-primary);
  }

  .convo-content {
    flex: 1;
    min-width: 0;
  }

  .convo-select {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .convo-select .convo-title {
    flex: 1;
    min-width: 0;
  }

  .convo-select:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: var(--radius-sm);
  }

  .convo-title {
    font-size: var(--fs-base);
    font-weight: 400;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }



  .rename-input {
    width: 100%;
    padding: 4px 8px;
    border: 0.5px solid var(--accent);
    background: var(--bg-input);
    color: var(--text-primary);
    border-radius: var(--radius-sm);
    font-size: 13px;
    font-weight: 500;
    outline: none;
  }

  .convo-actions {
    flex-shrink: 0;
    position: relative;
  }

  .kebab-btn {
    width: var(--control-sm);
    height: var(--control-sm);
    border: none;
    background: none;
    color: var(--text-muted);
    cursor: pointer;
    border-radius: var(--radius-sm);
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transition: all 0.15s;
  }

  .conversation-item:hover .kebab-btn,
  .conversation-item:focus-within .kebab-btn,
  .kebab-btn[aria-expanded="true"] {
    opacity: 1;
  }

  .kebab-btn:hover {
    background: var(--bg-surface);
    color: var(--text-primary);
  }

  .context-menu {
    position: absolute;
    top: 100%;
    right: 0;
    background: var(--bg-elevated);
    border: 0.5px solid var(--border-strong);
    border-radius: var(--radius-md);
    padding: 4px;
    min-width: 140px;
    box-shadow: var(--shadow-md);
    z-index: 10;
    animation: menuIn 150ms ease-out;
  }

  @keyframes menuIn {
    from {
      opacity: 0;
      transform: scale(0.95) translateY(-4px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  .context-menu-item {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: none;
    background: none;
    color: var(--text-primary);
    cursor: pointer;
    border-radius: var(--radius-sm);
    font-size: 13px;
    text-align: left;
    transition: background 0.15s;
  }

  .context-menu-item:hover {
    background: var(--bg-surface);
  }

  .context-menu-item.delete {
    color: var(--red);
  }

  .context-menu-item:focus-visible {
    background: var(--bg-surface);
    outline: 2px solid var(--focus-ring);
    outline-offset: -2px;
  }

  /* Issue 161: no red color-mix() tint behind "Delete": a 10% wash dropped the red text below 4.5:1
     in both themes. The neutral hover above keeps AA contrast (and needs no WebKitGTK fallback). */
  .bits-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
</style>
