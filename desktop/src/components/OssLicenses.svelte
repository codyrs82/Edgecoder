<script lang="ts">
  // Settings > About > Open-source licenses: the npm packages and Rust crates in this app and their
  // license texts. Data: src/lib/oss-licenses.json, made by scripts/gen-oss-licenses.mjs (loaded on
  // open so the ~1 MB of texts stays out of the main bundle).
  import Dialog from "./ui/Dialog.svelte";

  interface Props { onClose: () => void }
  let { onClose }: Props = $props();

  type Pkg = { name: string; version: string; license: string; repository?: string; ecosystem: string; texts: string[]; note?: string };
  type Notices = { packages: Pkg[]; texts: Record<string, string> };

  let notices = $state<Notices | null>(null);
  let loadError = $state("");
  let filter = $state("");
  let filterInput = $state<HTMLInputElement>();

  $effect(() => {
    import("../lib/oss-licenses.json")
      .then((m) => (notices = m.default as Notices))
      .catch((e) => (loadError = e instanceof Error ? e.message : String(e)));
  });

  const shown = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    const all = notices?.packages ?? [];
    return q ? all.filter((p) => p.name.toLowerCase().includes(q) || p.license.toLowerCase().includes(q)) : all;
  });
</script>

<Dialog labelledby="oss-title" width="680px" {onClose} initialFocus={() => filterInput}>
  <div class="sp oss">
    <h1 id="oss-title">Open-source licenses</h1>
    <p class="sp-lead">EdgeCoder is built with these open-source packages.</p>
    <input type="text" bind:this={filterInput} bind:value={filter} placeholder="Filter by name or license" aria-label="Filter packages" spellcheck="false" autocomplete="off" />
    {#if loadError}
      <p class="sp-err">{loadError}</p>
    {:else if !notices}
      <p class="sp-muted">Loading…</p>
    {:else}
      <ul class="oss-list" aria-label="Packages">
        {#each shown as p (p.ecosystem + p.name + p.version)}
          <li>
            <details>
              <summary><span class="oss-name">{p.name}</span> <span class="oss-ver">{p.version}</span><span class="oss-lic">{p.license}</span></summary>
              <div class="oss-body">
                {#if p.repository}<p class="oss-repo"><code>{p.repository}</code></p>{/if}
                {#if p.note}<p class="sp-muted">{p.note}</p>{/if}
                {#each p.texts as k (k)}<pre>{notices.texts[k]}</pre>{/each}
              </div>
            </details>
          </li>
        {:else}
          <li class="sp-muted">No package matches.</li>
        {/each}
      </ul>
    {/if}
    <div class="oss-actions"><button type="button" onclick={onClose}>Close</button></div>
  </div>
</Dialog>

<style>
  .oss { display: flex; flex-direction: column; gap: 10px; max-height: calc(100vh - 64px); }
  .oss h1 { margin: 0; }
  .oss p { margin: 0; }
  .oss-list { list-style: none; margin: 0; padding: 0; overflow-y: auto; min-height: 0; flex: 1; border: 1px solid var(--border); border-radius: 8px; }
  .oss-list li + li { border-top: 1px solid var(--border); }
  .oss-list li.sp-muted { padding: 8px 10px; }
  summary { display: flex; gap: 6px; align-items: baseline; padding: 6px 10px; cursor: pointer; font-size: var(--fs-sm); }
  .oss-name { font-weight: 500; overflow-wrap: anywhere; }
  .oss-ver { color: var(--text-secondary); font-size: var(--fs-xs); }
  .oss-lic { margin-left: auto; color: var(--text-secondary); font-size: var(--fs-xs); text-align: right; }
  .oss-body { padding: 0 10px 10px; display: flex; flex-direction: column; gap: 8px; }
  .oss-repo code { font-size: var(--fs-xs); overflow-wrap: anywhere; }
  pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--fs-xs); color: var(--text-secondary); max-height: 320px; overflow-y: auto; }
  .oss-actions { display: flex; justify-content: flex-end; }
</style>
