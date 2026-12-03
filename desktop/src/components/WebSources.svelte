<script lang="ts">
  // The web line under a web answer ("2 searches · 1 page · 1.2 cSats") with a quiet "Sources" link
  // that opens the numbered sources in place. Hidden unless asked for (lib/web-tool.ts asksForSources).
  import { open as openShell } from "@tauri-apps/plugin-shell";
  import { safeLinkUrl } from "../lib/markdown";
  import { citedSources, webFooter, type WebUsage } from "../lib/web-tool";

  interface Props {
    web: WebUsage;
    /** The answer's text: only the sources it cites are listed (all of them when it cites none). */
    text: string;
    /** Start with the list open: the user's message asked for sources. */
    open?: boolean;
  }
  let { web, text, open = false }: Props = $props();
  const sources = $derived(citedSources(text, web.sources));
  const footer = $derived(webFooter(web));
  // svelte-ignore state_referenced_locally
  let shown = $state(open);

  function host(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }
  function openLink(e: MouseEvent, url: string) {
    e.preventDefault();
    const safe = safeLinkUrl(url);
    if (safe) void openShell(safe).catch(() => {});
  }
</script>

{#if sources.length || footer}
  <div class="web-sources" data-testid="web-sources">
    <div class="footer">
      {#if footer}<span>{footer}</span>{/if}{#if footer && sources.length}<span aria-hidden="true">{" · "}</span>{/if}{#if sources.length}<button
          type="button"
          class="toggle"
          data-testid="web-sources-toggle"
          aria-expanded={shown}
          onclick={() => (shown = !shown)}>Sources</button
        >{/if}
    </div>
    {#if sources.length && shown}
      <ol data-testid="web-sources-list">
        {#each sources as s (s.n)}
          <li value={s.n}>
            <a href={s.url} target="_blank" rel="noopener noreferrer" onclick={(e) => openLink(e, s.url)}>{s.title}</a>
            <span class="host">{host(s.url)}</span>
          </li>
        {/each}
      </ol>
    {/if}
  </div>
{/if}

<style>
  .web-sources {
    margin-top: 8px;
    font-size: var(--fs-sm);
    line-height: 1.5;
  }
  ol {
    margin: 4px 0 0;
    padding-left: 22px;
  }
  a {
    color: var(--accent);
    overflow-wrap: anywhere;
  }
  .host {
    margin-left: 6px;
    color: var(--text-muted);
  }
  .footer {
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }
  .toggle {
    background: none;
    border: none;
    padding: 0;
    font: inherit;
    color: var(--text-muted);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .toggle:hover {
    color: var(--text);
  }
</style>
