<script lang="ts">
  import { open as openUrl } from "@tauri-apps/plugin-shell";
  import { logout, getMe, updateProfile, getAccountDeletion, sendAccountDeletionCode, requestAccountDeletion, cancelAccountDeletion, portalWebUrl } from "../lib/api";
  import type { AuthUser, AccountDeletionStatus } from "../lib/api";
  import SyncCheck from "../components/SyncCheck.svelte";

  interface Props {
    user: AuthUser;
    onLogout: () => void;
    /** The saved profile, so the sidebar shows the new name at once. */
    onUserChange?: (user: AuthUser) => void;
  }
  let { user, onLogout, onUserChange }: Props = $props();

  let profile: AuthUser | null = $state(null);
  let loading = $state(true);
  let name = $state("");
  let saving = $state(false);
  let saved = $state(false);
  let error = $state("");

  // Fetch fresh profile every time Account mounts
  $effect(() => {
    loading = true;
    getMe()
      .then((fresh) => { profile = fresh; })
      .catch(() => { profile = null; })
      .finally(() => {
        loading = false;
        name = (profile ?? user).displayName ?? "";
      });
  });

  // Use fetched profile, fall back to prop
  let display = $derived(profile ?? user);
  let dirty = $derived(name.trim() !== (display.displayName ?? ""));
  let initial = $derived((name.trim() || display.email).charAt(0).toUpperCase());

  async function save() {
    saving = true;
    error = "";
    try {
      await updateProfile(name.trim());
      const next = { ...display, displayName: name.trim() || null };
      profile = next;
      onUserChange?.(next);
      saved = true;
      setTimeout(() => (saved = false), 2000);
    } catch (e) {
      error = (e as Error).message;
    } finally {
      saving = false;
    }
  }

  // ── Delete account (7-day grace; the portal signs out other sessions) ──
  let del: AccountDeletionStatus | null = $state(null);
  let delOpen = $state(false);
  let delPw = $state("");
  let delCode = $state("");
  let delCodeSent = $state(false);
  let delSure = $state(false);
  let delBusy = $state(false);
  let delError = $state("");
  $effect(() => {
    getAccountDeletion().then((s) => (del = s)).catch(() => (del = null));
  });
  const delReady = $derived(delSure && (delPw.length > 0 || delCode.trim().length >= 6) && !delBusy);
  async function delSendCode() {
    delError = "";
    try { await sendAccountDeletionCode(); delCodeSent = true; } catch (e) { delError = (e as Error).message; }
  }
  async function delConfirm() {
    delBusy = true;
    delError = "";
    try {
      const r = await requestAccountDeletion(delCode.trim() ? { method: "email_code", code: delCode.trim() } : { method: "password", password: delPw });
      if (del) del = { ...del, scheduled: r.scheduled };
      delOpen = false;
    } catch (e) {
      delError = (e as Error).message;
    } finally {
      delPw = "";
      delCode = "";
      delBusy = false;
    }
  }
  async function delCancel() {
    delBusy = true;
    try { await cancelAccountDeletion(); if (del) del = { ...del, scheduled: null }; } catch (e) { delError = (e as Error).message; } finally { delBusy = false; }
  }
  const openWeb = (path: string) => void openUrl(portalWebUrl(path)).catch(() => window.open(portalWebUrl(path), "_blank", "noopener"));

  let loggingOut = $state(false);

  async function handleLogout() {
    loggingOut = true;
    try {
      await logout();
      onLogout();
    } finally {
      loggingOut = false;
    }
  }
</script>

<div class="sp">
  <h1>Profile</h1>

  {#if loading}
    <p class="sp-muted" role="status">Loading profile…</p>
  {:else}
    <div class="sp-group">
      <div class="sp-card">
        <div class="sp-row">
          <span class="avatar" aria-hidden="true">{initial}</span>
          <div class="sp-text">
            <span class="sp-title">{name.trim() || display.email.split("@")[0]}</span>
            <span class="sp-desc">{display.email}</span>
          </div>
        </div>
        <div class="sp-row">
          <div class="sp-text">
            <label class="sp-title" for="display-name">Display name</label>
            <span class="sp-desc">Shown in the app and on the web portal.</span>
          </div>
          <div class="sp-controls">
            <input id="display-name" type="text" maxlength="80" placeholder="Your name" bind:value={name} onkeydown={(e) => e.key === "Enter" && dirty && save()} />
            <button class="primary" disabled={!dirty || saving} onclick={save}>{saving ? "Saving…" : saved ? "Saved" : "Save"}</button>
          </div>
        </div>
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Email</span><span class="sp-desc">{display.email}</span></div>
          {#if display.emailVerified}
            <span class="sp-pill" style="color: var(--green)">Verified</span>
          {:else}
            <span class="sp-pill" style="color: var(--yellow)">Not verified</span>
          {/if}
        </div>
      </div>
      {#if error}<p class="sp-err">{error}</p>{/if}
    </div>

    <div class="sp-group">
      <div class="sp-card">
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Sign out</span><span class="sp-desc">This computer keeps running its agent; you can sign back in any time.</span></div>
          <button class="danger" onclick={handleLogout} disabled={loggingOut}>{loggingOut ? "Signing out…" : "Sign out"}</button>
        </div>
        <SyncCheck />
      </div>
    </div>

    {#if del}
      <div class="sp-group">
        <div class="sp-card">
          {#if del.scheduled}
            <div class="sp-row">
              <div class="sp-text">
                <span class="sp-title">Deletion scheduled</span>
                <span class="sp-desc">{del.scheduled.started ? "Your account is being deleted." : `Your account will be deleted on ${new Date(del.scheduled.executeAfterMs).toLocaleString()}.`}</span>
              </div>
              {#if !del.scheduled.started}<button onclick={delCancel} disabled={delBusy}>Cancel deletion</button>{/if}
            </div>
          {:else}
            <div class="sp-row">
              <div class="sp-text"><span class="sp-title">Delete account</span><span class="sp-desc">Deleted 7 days after you confirm. You can cancel until then.</span></div>
              <button class="danger" onclick={() => (delOpen = !delOpen)} disabled={!del.allowed}>Delete account…</button>
            </div>
            {#if delOpen}
              <div class="sp-row del-box">
                <ul class="sp-desc">
                  <li>Unspent cSats are lost. <button class="link" onclick={() => openWeb("/portal/settings/plan")}>Withdraw first</button>.</li>
                  <li>Your machines are unenrolled and cloud workspaces destroyed.</li>
                  <li>Chats, bits, keys and sign-ins are deleted.</li>
                </ul>
                {#if del.methods.password}
                  <input type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" bind:value={delPw} />
                {/if}
                {#if del.methods.emailCode}
                  {#if delCodeSent}
                    <input inputmode="numeric" maxlength="6" placeholder="6-digit code" aria-label="Code from the email" bind:value={delCode} />
                  {:else}
                    <button onclick={delSendCode}>Email me a code</button>
                  {/if}
                {/if}
                {#if del.methods.passkey}
                  <button class="link" onclick={() => openWeb("/portal/settings?delete=1#profile")}>Use a passkey on the web</button>
                {/if}
                <label class="del-sure"><input type="checkbox" bind:checked={delSure} /> I understand this can't be undone after 7 days.</label>
                <button class="danger" onclick={delConfirm} disabled={!delReady}>{delBusy ? "Deleting…" : "Delete my account"}</button>
              </div>
            {/if}
          {/if}
          {#if delError}<p class="sp-err">{delError}</p>{/if}
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .avatar {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-weight: 600;
    font-size: 16px;
    background: color-mix(in srgb, var(--accent) 25%, var(--bg-surface));
    color: var(--text-primary);
  }
  #display-name {
    width: 220px;
  }
  .del-box {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .del-box ul {
    margin: 0;
    padding-left: 18px;
  }
  .del-sure {
    display: flex;
    gap: 6px;
    align-items: center;
    font-size: 13px;
  }
  .link {
    background: none;
    border: none;
    padding: 0;
    color: var(--accent);
    text-decoration: underline;
    cursor: pointer;
    font: inherit;
  }
</style>
