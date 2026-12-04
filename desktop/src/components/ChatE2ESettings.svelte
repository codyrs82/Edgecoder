<script lang="ts">
  // Settings → General → End-to-end encryption (docs/chat-e2e.md, chat-e2e.ts). Shown only when
  // chatE2EAvailable() (a VITE_CHAT_E2E=1 build or the dev switch); off by default.
  import { chatCloud } from "../lib/chat-cloud-app";
  import { chatE2E } from "../lib/chat-e2e-app";
  import type { E2EPhase } from "../lib/chat-e2e";

  let phase = $state<E2EPhase | "signed-out" | "loading">("loading");
  let on = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  // Information, not an error (e.g. turned on with a key that already existed).
  let info = $state<string | null>(null);
  // The client's pendingRecoveryCode: set as soon as the portal has it, so it stays up (until
  // "I saved it") even when a later step of turning on fails.
  let recoveryCode = $state<string | null>(null);
  let myCode = $state<string | null>(null);
  let typedCode = $state("");
  let pending = $state<Array<{ deviceId: string; label: string; code: string }>>([]);
  let devices = $state<Array<{ deviceId: string; label: string; status: string; me: boolean; pq: boolean }>>([]);
  // Recovery passkeys are set up on the iPhone (iOS 18+); this app only shows them (docs/chat-e2e.md).
  let passkeys = $state(0);
  let passkeysStale = $state(false);
  let passkeyList = $state<Array<{ credentialId: string; createdAtMs: number }>>([]);
  // Removing a device: which recovery passkeys to remove with it (none by default; owner's choice).
  let removing = $state<{ deviceId: string; label: string } | null>(null);
  let removePasskeys = $state<string[]>([]);

  async function load() {
    const user = chatCloud.signedInAs;
    if (!user) { phase = "signed-out"; return; }
    try {
      await chatE2E.load(user);
      const v = await chatE2E.refresh();
      on = v.chatE2E;
      phase = chatE2E.phase;
      recoveryCode = chatE2E.pendingRecoveryCode;
      myCode = phase === "needs-approval" ? await chatE2E.mySafetyCode() : null;
      pending = phase === "ready" ? await chatE2E.pendingDevices() : [];
      devices = await Promise.all(v.devices.filter((d) => d.status !== "revoked").map(async (d) => ({ deviceId: d.deviceId, label: d.label, status: d.status, me: d.deviceId === chatE2E.deviceId, pq: await chatE2E.isPostQuantum(d.deviceId) })));
      passkeys = v.passkeys?.length ?? 0;
      passkeyList = (v.passkeys ?? []).map((p) => ({ credentialId: p.credentialId, createdAtMs: p.createdAtMs }));
      passkeysStale = !!v.currentKeyId && (v.passkeys ?? []).some((p) => !p.keyIds.includes(v.currentKeyId!));
    } catch {
      error = "Couldn't reach your account.";
    }
  }
  $effect(() => { void load(); });

  async function run(fn: () => Promise<void>) {
    busy = true;
    error = null;
    info = null;
    try {
      await fn();
      await load();
      void chatCloud.flush();
    } catch (e) {
      error = e instanceof Error && /recovery/.test(e.message) ? "That recovery code didn't work." : "That didn't work. Try again.";
    } finally {
      // Published before any step that could fail: shown with the error too.
      recoveryCode = chatE2E.pendingRecoveryCode;
      busy = false;
    }
  }

  const turnOn = () => run(async () => {
    const { recoveryCode: made } = await chatE2E.enable();
    // No new code: the account's key already existed (made earlier here or on another device).
    if (!made && !chatE2E.pendingRecoveryCode) info = "Turned on with your existing key. Lost its recovery code? Make a new one below.";
  });
  const savedCode = () => { chatE2E.recoveryCodeSaved(); recoveryCode = null; };
  const newCode = () => {
    if (!confirm("Make a new recovery code? The old one stops working.")) return;
    void run(async () => { await chatE2E.rotate(); });
  };
  const turnOff = () => {
    if (!confirm("Turn off end-to-end encryption? Your chats are uploaded again, encrypted only at rest.")) return;
    void run(() => chatE2E.disable());
  };
  const approve = (id: string) => run(() => chatE2E.approve(id));
  const recover = () => run(async () => { await chatE2E.recover(typedCode); typedCode = ""; });
  const revoke = (id: string, label: string) => {
    if (!confirm("Remove this device? A new key and recovery code are made.")) return;
    // With recovery passkeys: one more question, which of them the lost device could use.
    if (passkeyList.length) { removing = { deviceId: id, label }; removePasskeys = []; return; }
    void removeDevice(id, []);
  };
  const removeDevice = (id: string, credentialIds: string[]) => run(async () => {
    removing = null;
    // Passkeys first: their wraps open older keys, and the lost device may hold the passkey.
    for (const cid of credentialIds) await chatE2E.removePasskey(cid);
    await chatE2E.rotate({ revoke: id });
  });
  const passkeyLabel = (cid: string) => `Passkey ${cid.slice(0, 6)}`;
  const added = (ms: number) => new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<section class="sp-group" aria-labelledby="gen-e2e">
  <h2 class="sp-group-title" id="gen-e2e">End-to-end encryption (preview)</h2>
  <div class="sp-card">
    <div class="sp-row">
      <div class="sp-text">
        <span class="sp-title">Encrypt synced chats end to end</span>
        <span class="sp-desc">
          {#if phase === "signed-out"}Sign in to use this.
          {:else if phase === "needs-approval"}Approve this device from another one, or use your recovery code.
          {:else}Only your devices can read synced chats; the web app can't.{/if}
        </span>
      </div>
      <div class="sp-controls">
        {#if phase !== "signed-out" && phase !== "needs-approval" && phase !== "loading"}
          <button class="sp-switch" role="switch" aria-checked={on} aria-label="Encrypt synced chats end to end" disabled={busy} onclick={() => (on ? turnOff() : turnOn())}></button>
        {/if}
      </div>
    </div>

    {#if error}<div class="sp-row"><span class="sp-err" role="alert">{error}</span></div>{/if}
    {#if info}<div class="sp-row"><span class="sp-desc" data-testid="e2e-info">{info}</span></div>{/if}

    {#if recoveryCode}
      <div class="sp-row stack">
        <span class="sp-title">Your recovery code</span>
        <span class="sp-desc">Write it down. It's shown once and opens your chats if you lose every device.</span>
        <code class="code" data-testid="e2e-recovery-code">{recoveryCode}</code>
        <div><button onclick={savedCode}>I saved it</button></div>
      </div>
    {/if}

    {#if phase === "needs-approval"}
      <div class="sp-row stack">
        <span class="sp-title">This device's code</span>
        <code class="code" data-testid="e2e-my-code">{myCode}</code>
        <span class="sp-desc">Approve only if your other device shows the same code. Recovered on your iPhone with a passkey? Approve this device from there.</span>
      </div>
      <div class="sp-row">
        <input class="grow" aria-label="Recovery code" placeholder="Recovery code" bind:value={typedCode} />
        <button disabled={busy || !typedCode.trim()} onclick={recover}>Use recovery code</button>
      </div>
    {/if}

    {#each pending as d (d.deviceId)}
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">{d.label} wants access</span>
          <span class="sp-desc">Approve only if it shows <code>{d.code}</code></span>
        </div>
        <div class="sp-controls"><button disabled={busy} onclick={() => approve(d.deviceId)}>Approve</button></div>
      </div>
    {/each}

    {#if phase === "ready"}
      {#each devices.filter((d) => d.status === "active") as d (d.deviceId)}
        <div class="sp-row">
          <div class="sp-text">
            <span class="sp-title">{d.label}{d.me ? " (this device)" : ""}</span>
            <span class="sp-desc" data-testid="e2e-device-crypto">{d.pq ? "Post-quantum encryption" : /iphone/i.test(d.label) ? "Classic encryption — update iOS for post-quantum" : "Classic encryption"}</span>
          </div>
          <div class="sp-controls">{#if !d.me}<button disabled={busy} onclick={() => revoke(d.deviceId, d.label)}>Remove</button>{/if}</div>
        </div>
      {/each}
      {#if removing}
        <div class="sp-row stack" role="group" aria-labelledby="e2e-rm-pk" data-testid="e2e-remove-passkeys">
          <span class="sp-title" id="e2e-rm-pk">Also remove recovery passkeys?</span>
          <span class="sp-desc">Pick any {removing.label} could use.</span>
          {#each passkeyList as p (p.credentialId)}
            <label class="pk"><input type="checkbox" bind:group={removePasskeys} value={p.credentialId} /> {passkeyLabel(p.credentialId)} · added {added(p.createdAtMs)}</label>
          {/each}
          <div>
            <button disabled={busy} onclick={() => removing && removeDevice(removing.deviceId, [...removePasskeys])}>Remove device</button>
            <button disabled={busy} onclick={() => (removing = null)}>Cancel</button>
          </div>
        </div>
      {/if}
      {#if on}
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Recovery code</span></div>
          <div class="sp-controls"><button disabled={busy} onclick={newCode}>Make a new recovery code</button></div>
        </div>
      {/if}
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Recovery passkeys</span>
          <span class="sp-desc" data-testid="e2e-passkeys">
            {#if passkeys === 0}Add one in the EdgeCoder iPhone app (iOS 18 or later).
            {:else}{passkeys} set up on iPhone.{#if passkeysStale}{" "}Open the iPhone app to cover your newest key.{/if}{/if}
          </span>
        </div>
      </div>
    {/if}
  </div>
</section>

<style>
  .code { font-size: 1.05em; letter-spacing: 0.04em; user-select: all; }
  .grow { flex: 1; min-width: 0; }
  .pk { display: flex; gap: 6px; align-items: center; }
</style>
