<script lang="ts">
  // `edgecoder login` on this computer asks to sign in (lib/cli-approve.ts). The code is the one
  // the terminal shows, so the user can check it is theirs before approving.
  import type { CliAnswer } from "../lib/cli-approve";

  let {
    userCode,
    answer,
    onDone,
  }: {
    userCode: string;
    answer: (deny: boolean) => Promise<CliAnswer>;
    onDone: (result: CliAnswer, denied: boolean) => void;
  } = $props();

  let busy = $state(false);
  let failed = $state(false);

  async function reply(deny: boolean) {
    busy = true;
    failed = false;
    const r = await answer(deny).catch((): CliAnswer => "error");
    busy = false;
    // A network hiccup or a refused request (rate limit, outage) keeps the question open; anything else is final.
    if (r === "error") failed = true;
    else onDone(r, deny);
  }
</script>

<div class="cli-backdrop">
  <div class="sp-card cli-approve" role="dialog" aria-modal="true" aria-labelledby="cli-approve-title" aria-describedby="cli-approve-desc">
    <div class="sp-text">
      <span class="sp-title" id="cli-approve-title">Sign in a terminal?</span>
      <span class="sp-desc" id="cli-approve-desc">Approve only if <code>edgecoder login</code> shows this code.</span>
    </div>
    <div class="code" data-testid="cli-approve-code">{userCode}</div>
    {#if failed}
      <span class="sp-desc err" role="alert">Couldn't approve right now. Try again.</span>
    {/if}
    <div class="actions">
      <button class="primary" disabled={busy} onclick={() => void reply(false)}>Approve</button>
      <button disabled={busy} onclick={() => void reply(true)}>Deny</button>
    </div>
  </div>
</div>

<style>
  .cli-backdrop {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--scrim);
    z-index: 1000;
    padding: 16px;
  }
  .cli-approve { max-width: 420px; display: flex; flex-direction: column; gap: 14px; padding: 18px; }
  .code {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 22px;
    letter-spacing: 0.12em;
    text-align: center;
    padding: 8px 0;
  }
  .err { color: var(--danger, inherit); }
  .actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
</style>
