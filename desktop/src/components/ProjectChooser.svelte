<script lang="ts">
  // The folder chip of an empty coding chat: which project the chat will work in. Unset ("Choose a
  // project") for a plain New chat; a recent project, No project (a fresh scratch folder), Open
  // folder or Clone from GitHub. After the chat's first message the header shows the folder fixed.
  import { Popover } from "bits-ui";
  import { Check, ChevronDown, Cloud, Folder, FolderGit2, FolderOpen, FolderDot } from "@lucide/svelte";
  import { loadRecentProjects, projectName, tildePath } from "../lib/projects";

  interface Props {
    /** The chosen project, or null while unset. */
    root: string | null;
    onPick: (root: string) => void;
    /** No project: a fresh scratch folder. */
    onScratch?: () => void;
    onOpenFolder?: () => void;
    onClone?: () => void;
    /** Run it in the cloud instead (a GitHub repository, no Mac): the New session sheet. */
    onCloud?: () => void;
  }
  let { root, onPick, onScratch, onOpenFolder, onClone, onCloud }: Props = $props();

  let open = $state(false);
  let recent = $state(loadRecentProjects().slice(0, 6));

  function choose(fn: (() => void) | undefined) {
    open = false;
    fn?.();
  }
</script>

<Popover.Root bind:open onOpenChange={(o) => { if (o) recent = loadRecentProjects().slice(0, 6); }}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <button {...props} class="chooser" class:unset={!root} type="button" aria-label={root ? `Project ${projectName(root)}: change` : "Choose a project"} title={root ? tildePath(root) : "Choose the project this chat works in"}>
        <Folder size={14} aria-hidden="true" /><span class="name">{root ? projectName(root) : "Choose a project"}</span><ChevronDown size={12} aria-hidden="true" />
      </button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content role="dialog" class="ui-popup pc-pop" align="start" sideOffset={6} collisionPadding={8} aria-label="Choose a project">
      {#if recent.length > 0}
        <div class="pop-title">Recent projects</div>
        <ul class="list">
          {#each recent as r (r.root)}
            <li>
              <button class="item" type="button" title={tildePath(r.root)} aria-current={r.root === root ? "true" : undefined} onclick={() => choose(() => onPick(r.root))}>
                <span class="tick">{#if r.root === root}<Check size={13} />{/if}</span><span class="label">{projectName(r.root)}</span><span class="path">{tildePath(r.root)}</span>
              </button>
            </li>
          {/each}
        </ul>
        <div class="sep" role="separator"></div>
      {/if}
      <ul class="list">
        {#if onScratch}
          <li><button class="item" type="button" onclick={() => choose(onScratch)}><span class="tick"><FolderDot size={13} /></span><span class="label">No project</span><span class="path">a new scratch folder</span></button></li>
        {/if}
        {#if onOpenFolder}
          <li><button class="item" type="button" onclick={() => choose(onOpenFolder)}><span class="tick"><FolderOpen size={13} /></span><span class="label">Open folder…</span></button></li>
        {/if}
        {#if onClone}
          <li><button class="item" type="button" onclick={() => choose(onClone)}><span class="tick"><FolderGit2 size={13} /></span><span class="label">Clone from GitHub…</span></button></li>
        {/if}
      </ul>
      {#if onCloud}
        <div class="sep" role="separator"></div>
        <ul class="list">
          <li><button class="item" type="button" onclick={() => choose(onCloud)}><span class="tick"><Cloud size={13} /></span><span class="label">In the cloud…</span><span class="path">a GitHub repository, no Mac needed</span></button></li>
        </ul>
      {/if}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  .chooser {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: var(--control-sm);
    padding: 0 6px;
    margin-left: -6px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-primary);
    font: inherit;
    font-size: var(--fs-xs);
    font-weight: 500;
    cursor: pointer;
    min-width: 0;
    flex-shrink: 1;
  }
  .chooser :global(svg) {
    flex-shrink: 0;
    color: var(--text-secondary);
  }
  .chooser.unset {
    color: var(--accent);
  }
  .chooser:hover {
    background: var(--bg-surface);
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  :global(.pc-pop) {
    width: 300px;
    padding: 6px;
  }
  .pop-title {
    margin: 4px 6px 4px;
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--text-secondary);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    height: var(--control-md);
    padding: 0 6px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-primary);
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    text-align: left;
  }
  .item:hover, .item:focus-visible {
    background: var(--bg-surface);
    outline: none;
  }
  .tick {
    display: inline-flex;
    width: 14px;
    flex-shrink: 0;
    color: var(--accent);
  }
  .label {
    white-space: nowrap;
  }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: right;
    color: var(--text-muted);
    font-size: var(--fs-xs);
  }
  .sep {
    height: 0.5px;
    margin: 4px 0;
    background: var(--border);
  }
</style>
