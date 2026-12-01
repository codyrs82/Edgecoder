<script lang="ts">
  // Settings > Network: the whole network, worldwide (GET /v1/ide/network/world through this
  // machine's agent). Coordinators are hubs, machines sit around the coordinator they are on at a
  // distance set by the coordinator's measured round trip to them. Other people's machines are
  // masked (an OS family and a short hash); yours are named. "Latency to you" is an estimate:
  // your round trip to the machine's coordinator plus the coordinator's round trip to the machine.
  // Your own machines on the same local network are measured directly by this computer's IDE
  // provider (src/apps/ide/network-world.ts) and sit beside "You" with a "Same network" badge.
  // A failed refresh is quiet (lib/refresh-quiet.ts): the last view stays, retried on a backoff.
  // Pulses (lib/world-view.ts pulseLanes): dots travel along the lines while calls are in flight,
  // machine → coordinator while a reply streams; your own requests light You → coordinator →
  // machine in the accent. SVG animations keyed per dot, so a refresh leaves them running; each
  // dot's begin is on the wall clock (pulseBegin). Reduced motion: no dots, line weight and a "Live"
  // badge. A hidden window pauses them.
  import { backendReady, isRemoteMode, networkWorld, type WorldView } from "../lib/api";
  import ErrorBanner from "../components/ErrorBanner.svelte";
  import ServiceNotice from "../components/ServiceNotice.svelte";
  import OfflinePlaceholder from "../components/OfflinePlaceholder.svelte";
  import { connectivity, onBackOnline } from "../lib/connectivity";
  import { inDesktopShell, noteServiceNetworkFailure, onServiceReady, serviceStatus } from "../lib/service-status";
  import Skeleton from "../components/Skeleton.svelte";
  import { clampIndex, nextNodeIndex } from "../lib/mesh-layout";
  import {
    continentName,
    displayName,
    filterRows,
    formatMs,
    hostOf,
    hubBadge,
    nearestText,
    nearestToYou,
    nearness,
    regionText,
    rowsFor,
    sortRows,
    worldLayout,
    hardwareKind,
    kindShapeSvg,
    HARDWARE_KINDS,
    activityOf,
    activitySummary,
    activityText,
    heartbeatBegin,
    pulseBegin,
    pulseLanes,
    yourPath,
    HEARTBEAT_MS,
    HUB_R,
    RING_MAX,
    type PulseLane,
    type SortKey,
    type WorldRow,
  } from "../lib/world-view";
  import { initialRefreshState, refreshFailed, refreshSucceeded, retryDelayMs, showBanner, staleNote } from "../lib/refresh-quiet";

  interface Props {
    /** Polling interval in ms (default 15 000). */
    pollInterval?: number;
  }
  let { pollInterval = 15_000 }: Props = $props();

  let view = $state<WorldView | null>(null);
  let offline = $state<string | null>(null);
  let loading = $state(true);
  let noLocalAgent = $state(false);
  let refreshState = $state(initialRefreshState());
  let now = $state(Date.now());
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last failure's own text (the server's message, or "blocked" when /health answers). */
  let lastError = $state("");
  // The local service being down is never this page's error: ServiceNotice says it's starting.
  let serviceDown = $derived($serviceStatus.phase !== "ready");
  let offlineNow = $derived($connectivity.state === "offline");
  let error = $derived(!serviceDown && showBanner(refreshState, now) ? (view ? "Couldn't refresh the network view. Showing the last one." : `Couldn't load the network${lastError ? `: ${lastError}` : "."}`) : "");
  let quietNote = $derived(view ? staleNote(refreshState, now) : null);

  let mode: "graph" | "cards" = $state("graph");
  let scope: "all" | "mine" = $state("all");
  let model = $state("");
  let sortKey: SortKey = $state("latency");
  let sortDir: "asc" | "desc" = $state("asc");

  let rows = $derived(view ? rowsFor(view) : []);
  let visible = $derived(sortRows(filterRows(rows, { scope, model }), sortKey, sortDir));
  let layout = $derived(view ? worldLayout(view, visible) : null);
  let nearest = $derived(nearestToYou(rows, view?.selfAgentId));
  let coordById = $derived(new Map((view?.coordinators ?? []).map((c) => [c.id, c])));
  let hubById = $derived(new Map((layout?.hubs ?? []).map((h) => [h.id, h])));
  let modelOptions = $derived((view?.models ?? []).filter((m) => m.online > 0 || m.model === model));
  let lanes = $derived(view && layout ? pulseLanes(view, layout) : []);
  let laneById = $derived(new Map(lanes.map((l) => [l.id, l])));
  let path = $derived(view ? yourPath(view) : null);
  let summary = $derived(view ? activitySummary(view, view.selfAgentId) : "");

  // Motion: off for reduced motion; paused while the window is hidden.
  const motionQuery = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  let reducedMotion = $state(!!motionQuery?.matches);
  let paused = $state(typeof document !== "undefined" && document.hidden);
  /** When the graph's SVG (and its animation timeline) started: dots are placed on the wall clock from it. */
  let svgBornMs = $state(Date.now());
  function svgClock(_node: SVGSVGElement): void {
    svgBornMs = Date.now();
  }
  $effect(() => {
    const onVisibility = () => (paused = document.hidden);
    const onMotion = () => (reducedMotion = !!motionQuery?.matches);
    document.addEventListener("visibilitychange", onVisibility);
    motionQuery?.addEventListener?.("change", onMotion);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      motionQuery?.removeEventListener?.("change", onMotion);
    };
  });
  $effect(() => {
    const svg = graphEl as (SVGSVGElement & { pauseAnimations?: () => void; unpauseAnimations?: () => void }) | undefined;
    if (!svg) return;
    if (paused) svg.pauseAnimations?.();
    else svg.unpauseAnimations?.();
  });
  function lvl(lane: PulseLane | undefined): string {
    return lane && lane.level ? `lvl-${lane.level}` : "";
  }
  function dotPath(lane: PulseLane, i: number): string {
    return lane.twoWay && i % 2 === 1 ? `M${lane.x2} ${lane.y2} L${lane.x1} ${lane.y1}` : `M${lane.x1} ${lane.y1} L${lane.x2} ${lane.y2}`;
  }

  // Graph selection: hover shows a machine, click (or Enter) pins it.
  let selectedId: string | null = $state(null);
  let hoverId: string | null = $state(null);
  /** The machine with keyboard focus: its name shows on the map even where it is hidden. */
  let focusedId: string | null = $state(null);
  let labelById = $derived(new Map((layout?.labels ?? []).map((l) => [l.id, l])));
  /** Map names, the placed ones first, so a revealed hidden one draws over them. */
  let labelOrder = $derived([...(layout?.labels ?? []).filter((l) => l.visible), ...(layout?.labels ?? []).filter((l) => !l.visible)]);
  let mineIds = $derived(new Set(visible.filter((r) => r.agent.mine).map((r) => r.agent.id)));
  let focusIndex = $state(0);
  let safeFocus = $derived(clampIndex(focusIndex, layout?.agents.length ?? 0));
  let graphEl: SVGSVGElement | undefined = $state(undefined);
  let detail: WorldRow | null = $derived(rows.find((r) => r.agent.id === (hoverId ?? selectedId)) ?? null);
  $effect(() => {
    if (selectedId !== null && !visible.some((r) => r.agent.id === selectedId)) selectedId = null;
  });

  async function refresh(): Promise<void> {
    await backendReady;
    // Not ready yet: nothing to load; onServiceReady below loads it the moment it answers.
    if ($serviceStatus.phase !== "ready") {
      loading = false;
      return;
    }
    if (isRemoteMode()) {
      noLocalAgent = true;
      loading = false;
      // In the desktop app the local service is ours: have the status look again.
      if (inDesktopShell()) noteServiceNetworkFailure();
      return;
    }
    noLocalAgent = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    try {
      const r = await networkWorld();
      if (r.connected) {
        view = r as WorldView;
        offline = null;
      } else {
        offline = r.reason ?? "not_connected";
      }
      refreshState = refreshSucceeded(refreshState, Date.now());
      lastError = "";
    } catch (e) {
      const status = (e as { status?: number }).status;
      lastError = e instanceof Error ? e.message : "";
      // A rate limit only delays the next refresh; the last view stays up.
      if (status !== 429) {
        refreshState = refreshFailed(refreshState, Date.now(), status);
        // Retry soon (2 s, 5 s, then 15 s) rather than waiting out the poll interval.
        if (!refreshState.authError) retryTimer = setTimeout(refresh, retryDelayMs(refreshState.failures));
      }
    } finally {
      now = Date.now();
      loading = false;
    }
  }

  $effect(() => {
    void refresh();
    const t = setInterval(refresh, pollInterval);
    // Keeps "Updated 40 s ago" and the banner's 60 s rule current between refreshes.
    const tick = setInterval(() => (now = Date.now()), 5_000);
    // Back from starting / restarting, or back online: load at once, with a clean failure count.
    const reload = () => {
      refreshState = initialRefreshState();
      void refresh();
    };
    const offReady = onServiceReady(reload);
    const offOnline = onBackOnline(reload);
    return () => {
      offReady();
      offOnline();
      clearInterval(t);
      clearInterval(tick);
      if (retryTimer) clearTimeout(retryTimer);
    };
  });

  function setSort(key: SortKey): void {
    if (sortKey === key) sortDir = sortDir === "asc" ? "desc" : "asc";
    else {
      sortKey = key;
      sortDir = "asc";
    }
  }

  function statusText(s: string): string {
    return s === "busy" ? "Busy" : s === "idle" ? "Idle" : "Not seen lately";
  }

  function nodeLabel(r: WorldRow): string {
    const a = r.agent;
    const who = a.mine ? `Your machine ${displayName(a, view?.selfAgentId)}` : `Machine ${a.label}`;
    const lat = r.estimateMs === null ? "latency unknown" : r.sameNetwork ? `on your network, ${formatMs(r.estimateMs)} from you` : `about ${r.estimateMs} ms from you`;
    const kind = HARDWARE_KINDS.find((k) => k[0] === hardwareKind(a.computeClass, a.os))?.[1] ?? "CPU";
    return `${who}, ${kind}, ${statusText(a.status).toLowerCase()}, ${regionText(a)}, ${a.models.length} model${a.models.length === 1 ? "" : "s"}, ${lat}`;
  }

  function onNodeKey(e: KeyboardEvent, i: number, id: string): void {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      selectedId = selectedId === id ? null : id;
      return;
    }
    if (e.key === "Escape") {
      selectedId = null;
      return;
    }
    const next = nextNodeIndex(e.key, i, layout?.agents.length ?? 0);
    if (next === null) return;
    e.preventDefault();
    focusIndex = next;
    graphEl?.querySelectorAll<SVGGElement>("[data-node]")[next]?.focus();
  }

  function coordName(id: string): string {
    const c = coordById.get(id);
    return c ? `${hostOf(c.url)}${c.region ? ` (${c.region})` : ""}` : "unknown coordinator";
  }

  const SORTS: Array<[SortKey, string]> = [["latency", "Nearest"], ["region", "Region"], ["model", "Model"], ["status", "Status"]];
</script>

<div class="sp world">
  <h1>Network</h1>
  <p class="sp-lead">Every EdgeCoder machine online, worldwide, and the coordinators that connect them. Other people's machines are masked; yours are named.</p>

  {#if offlineNow}
    <OfflinePlaceholder detail="The network view needs a connection to the EdgeCoder network." />
  {:else if serviceDown || (noLocalAgent && inDesktopShell())}
    <ServiceNotice starting={noLocalAgent} />
  {:else if noLocalAgent}
    <div class="sp-card"><div class="sp-row"><span class="sp-muted">The network view comes from EdgeCoder on your computer. Open it in the EdgeCoder desktop app.</span></div></div>
  {:else if error}
    <ErrorBanner message={error} onRetry={refresh} />
  {:else if quietNote}
    <p class="sp-muted quiet-note" role="status">{quietNote}</p>
  {/if}

  {#if offlineNow}
    <!-- Offline: the placeholder above; the last view is not shown as if it were current. -->
  {:else if loading && !view}
    <div class="stats" aria-busy="true">
      {#each Array(4) as _}<div class="sp-card stat"><Skeleton lines={2} height="1rem" /></div>{/each}
    </div>
  {:else if offline && !view}
    <div class="sp-card notice">
      <h2>This computer isn't on the network yet</h2>
      <p class="sp-muted">
        {#if offline === "not_enrolled"}
          Turn on network compute in Settings › Compute. Once this computer is enrolled, every coordinator and every machine on the network shows here, with how far each one is from you.
        {:else if offline === "rate_limited"}
          The coordinator asked us to slow down; the view will refresh in a moment.
        {:else}
          Your agent couldn't reach its coordinator. The view will refresh when it does.
        {/if}
      </p>
    </div>
  {:else if view}
    <section class="stats" aria-label="Network summary">
      <div class="sp-card stat">
        <span class="sp-desc">Machines online</span>
        <span class="sp-big">{view.totals.online}</span>
        <span class="sp-desc">{view.totals.busy} busy · {view.totals.slotsUsed} of {view.totals.slots} slots in use</span>
      </div>
      <div class="sp-card stat">
        <span class="sp-desc">Coordinators</span>
        <span class="sp-big">{view.totals.coordinators}</span>
        <span class="sp-desc">{view.coordinators.map((c) => c.region ?? hostOf(c.url)).join(" · ")}</span>
      </div>
      <div class="sp-card stat">
        <span class="sp-desc">Models available</span>
        <span class="sp-big">{view.totals.models}</span>
        <span class="sp-desc">{view.models.slice(0, 2).map((m) => m.model).join(", ") || "None online"}</span>
      </div>
      <div class="sp-card stat">
        <span class="sp-desc">Nearest to you</span>
        {#if nearest.length}
          <span class="sp-big">{formatMs(nearest[0].estimateMs, !nearest[0].sameNetwork)}</span>
          <span class="sp-desc" title={nearest.map((r) => nearestText(r, view?.selfAgentId)).join(" · ")}>{nearest.map((r) => nearestText(r, view?.selfAgentId)).join(" · ")}</span>
        {:else}
          <span class="sp-big">—</span>
          <span class="sp-desc">No latency measured yet</span>
        {/if}
      </div>
    </section>

    <section class="sp-group" aria-label="Machines">
      <div class="toolbar">
        <div class="sp-seg" role="group" aria-label="View">
          <button type="button" class:active={mode === "graph"} aria-pressed={mode === "graph"} onclick={() => (mode = "graph")}>Graph</button>
          <button type="button" class:active={mode === "cards"} aria-pressed={mode === "cards"} onclick={() => (mode = "cards")}>Cards</button>
        </div>
        <div class="sp-seg" role="group" aria-label="Whose machines">
          <button type="button" class:active={scope === "all"} aria-pressed={scope === "all"} onclick={() => (scope = "all")}>Everyone</button>
          <button type="button" class:active={scope === "mine"} aria-pressed={scope === "mine"} onclick={() => (scope = "mine")}>My machines ({view.totals.mine})</button>
        </div>
        <label class="model-filter">
          <span>Model</span>
          <select bind:value={model}>
            <option value="">Any model</option>
            {#each modelOptions as m (m.model)}<option value={m.model}>{m.model} ({m.online})</option>{/each}
          </select>
        </label>
        {#if mode === "cards"}
          <div class="sp-seg sorts" role="group" aria-label="Sort machines">
            {#each SORTS as [key, label] (key)}
              <button type="button" class:active={sortKey === key} aria-pressed={sortKey === key} onclick={() => setSort(key)}>
                {label}{#if sortKey === key}<span aria-hidden="true"> {sortDir === "asc" ? "↑" : "↓"}</span><span class="vh">, {sortDir === "asc" ? "ascending" : "descending"}</span>{/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>

      {#if mode === "graph" && layout}
        <div class="graph-wrap">
          <div class="sp-card graph-card">
            <svg
              bind:this={graphEl}
              use:svgClock
              class="graph"
              class:still={reducedMotion}
              class:paused
              viewBox="0 0 {layout.width} {layout.height}"
              role="group"
              aria-describedby="world-activity"
              aria-label="Network graph: {layout.hubs.length} coordinators and {layout.agents.length} machines. Arrow keys move between machines, Enter pins a machine's details."
            >
              {#each layout.rings as ring (ring.hubId + ring.ms)}
                {@const hub = hubById.get(ring.hubId)}
                {#if hub}
                  <circle class="ring" cx={hub.x} cy={hub.y} r={ring.r} aria-hidden="true" />
                {/if}
              {/each}
              {#each view.links as link (link.from + link.to)}
                {@const a = hubById.get(link.from)}
                {@const b = hubById.get(link.to)}
                {@const mesh = laneById.get(`mesh:${[link.from, link.to].sort().join("|")}`)}
                {#if a && b}
                  <line class="clink {lvl(mesh)}" x1={a.x} y1={a.y} x2={b.x} y2={b.y} aria-hidden="true" />
                  {#if mesh?.heartbeat && !reducedMotion}
                    <line class="beat" x1={a.x} y1={a.y} x2={b.x} y2={b.y} aria-hidden="true">
                      <animate attributeName="stroke-opacity" values="0;0.5;0;0" keyTimes="0;0.08;0.22;1" dur="{HEARTBEAT_MS}ms" begin={heartbeatBegin(svgBornMs)} repeatCount="indefinite" />
                    </line>
                  {/if}
                {/if}
              {/each}
              {#if layout.you}
                {#each layout.agents.filter((n) => n.lan) as node (node.id)}
                  <line class="lan-link" x1={layout.you.x} y1={layout.you.y} x2={node.x} y2={node.y} aria-hidden="true" />
                {/each}
                {#each layout.hubs as hub (hub.id)}
                  {@const lane = laneById.get(`you:${hub.id}`)}
                  {#if lane}
                    <line class="you-link" class:yours={lane.yours} x1={layout.you.x} y1={layout.you.y} x2={hub.x} y2={hub.y} aria-hidden="true" />
                    {#if lane.heartbeat && !reducedMotion}
                      <line class="beat" x1={layout.you.x} y1={layout.you.y} x2={hub.x} y2={hub.y} aria-hidden="true">
                        <animate attributeName="stroke-opacity" values="0;0.35;0;0" keyTimes="0;0.08;0.22;1" dur="{HEARTBEAT_MS}ms" begin={heartbeatBegin(svgBornMs + HEARTBEAT_MS / 2)} repeatCount="indefinite" />
                      </line>
                    {/if}
                  {/if}
                {/each}
              {/if}
              {#each layout.agents as node (node.id)}
                {@const hub = hubById.get(node.hubId)}
                {@const lane = laneById.get(`spoke:${node.id}`)}
                {#if hub}<line class="spoke {lvl(lane)}" class:yours={lane?.yours} class:spoke-on={detail?.agent.id === node.id} x1={hub.x} y1={hub.y} x2={node.x} y2={node.y} aria-hidden="true" />{/if}
              {/each}
              <!-- Busy machines glow softly (static). -->
              {#each layout.agents.filter((n) => activityOf(n.row.agent).callsNow > 0) as node (node.id)}
                <circle class="glow" cx={node.x} cy={node.y} r={node.r + 7} aria-hidden="true" />
              {/each}
              {#if !reducedMotion}
                <g class="pulses" aria-hidden="true">
                  {#each lanes as lane (lane.id)}
                    {#each Array.from({ length: lane.count }, (_, i) => i) as i (`${lane.id}:${i}`)}
                      <circle class="pulse k-{lane.kind}" class:yours={lane.yours} class:faint={lane.faint} r={lane.kind === "mesh" ? 3.5 : 2.8} opacity="0">
                        <animateMotion dur="{lane.periodMs}ms" begin={pulseBegin(lane, i, svgBornMs)} repeatCount="indefinite" path={dotPath(lane, i)} />
                        <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.82;1" dur="{lane.periodMs}ms" begin={pulseBegin(lane, i, svgBornMs)} repeatCount="indefinite" />
                      </circle>
                    {/each}
                  {/each}
                </g>
              {/if}
              {#each layout.hubs as hub (hub.id)}
                <g class="hub" class:hub-down={!hub.coordinator.reachable} transform="translate({hub.x} {hub.y})">
                  <title>{hostOf(hub.coordinator.url)} · {hub.coordinator.agentsOnline} machines online{hub.coordinator.reachable ? "" : " · not reachable"}</title>
                  <circle r={HUB_R} />
                  <text class="hub-region" y="4" text-anchor="middle">{hubBadge(hub.coordinator)}</text>
                </g>
              {/each}
              {#each layout.agents as node, i (node.id)}
                {@const a = node.row.agent}
                <g
                  data-node
                  class="node st-{a.status} k-{hardwareKind(a.computeClass, a.os)}"
                  class:mine={a.mine}
                  class:lan={node.lan}
                  class:selected={selectedId === a.id}
                  transform="translate({node.x} {node.y})"
                  role="button"
                  tabindex={i === safeFocus ? 0 : -1}
                  aria-pressed={selectedId === a.id}
                  aria-label={nodeLabel(node.row)}
                  onclick={() => { focusIndex = i; selectedId = selectedId === a.id ? null : a.id; }}
                  onkeydown={(e) => onNodeKey(e, i, a.id)}
                  onmouseenter={() => (hoverId = a.id)}
                  onmouseleave={() => (hoverId = null)}
                  onfocus={() => { focusIndex = i; focusedId = a.id; }}
                  onblur={() => { if (focusedId === a.id) focusedId = null; }}
                >
                  <title>{labelById.get(a.id)?.full ?? a.label}</title>
                  <!-- Shape and colour by hardware kind (the shared kindShapeSvg; never colour alone). -->
                  {@html kindShapeSvg(hardwareKind(a.computeClass, a.os), node.r, "wv-shape")}
                  {#if a.mine}<circle class="mine-ring" r={node.r + 4} />{/if}
                  {#if path?.machines.includes(a.id)}<circle class="serving-ring" r={node.r + (a.mine ? 8 : 5)} />{/if}
                </g>
              {/each}
              {#if layout.you}
                <g class="you" transform="translate({layout.you.x} {layout.you.y})" aria-hidden="true">
                  <circle r="10" />
                </g>
              {/if}
              <!-- Every word last, over the lines and the nodes, each with a halo in the card's colour.
                   Machine names come placed by placeLabels (lib/world-view.ts); a hidden one shows
                   while its machine is hovered, focused or selected. -->
              <g class="labels" aria-hidden="true">
                {#each layout.rings as ring (ring.hubId + ring.ms)}
                  <text class="ring-label" x={ring.lx} y={ring.ly}>{ring.ms} ms</text>
                {/each}
                <!-- Round trips on the coordinator lines and the "You" lines, placed clear of hubs and names (placeLinkLabels). -->
                {#each layout.linkLabels as ll (ll.key)}
                  {#if ll.kind === "mesh"}
                    <text class="clink-label" x={ll.x} y={ll.y} text-anchor={ll.anchor}>{ll.text}</text>
                  {:else if laneById.get(ll.key)}
                    <text class="you-link-label" x={ll.x} y={ll.y} text-anchor={ll.anchor}>{ll.text}</text>
                  {/if}
                {/each}
                {#if layout.you}
                  {#each layout.agents.filter((n) => n.lan) as node (node.id)}
                    <text class="lan-link-label" x={(layout.you.x + node.x) / 2} y={layout.you.y - 8} text-anchor="middle">{formatMs(node.row.estimateMs)}</text>
                  {/each}
                  <text class="you-label" x={layout.you.x} y={layout.you.y + 26} text-anchor="middle">You</text>
                {/if}
                {#each layout.hubs as hub (hub.id)}
                  <text class="hub-host" x={hub.x} y={hub.y + RING_MAX + 22} text-anchor="middle">{hostOf(hub.coordinator.url)}</text>
                {/each}
                {#each labelOrder as l (l.id)}
                  <text
                    class="node-label"
                    class:mine={mineIds.has(l.id)}
                    class:off={!l.visible}
                    class:on={l.id === hoverId || l.id === selectedId || l.id === focusedId}
                    data-label-for={l.id}
                    x={l.x}
                    y={l.y}
                    text-anchor={l.anchor}>{l.text}</text>
                {/each}
              </g>
            </svg>
            <p class="vh" id="world-activity">{summary}</p>
            <div class="legend" aria-hidden="true">
              {#if reducedMotion}<span class="live"><i class="dot idle"></i>Live</span>{/if}
              {#each HARDWARE_KINDS as [k, label] (k)}
                <span><svg class="kmark k-{k}" viewBox="-6 -6 12 12" width="10" height="10">{@html kindShapeSvg(k, 4.6, "wv-shape")}</svg>{label}</span>
              {/each}
              <span><i class="dot busy"></i>Busy</span>
              <span><i class="dot stale"></i>Not seen lately</span>
              <span><i class="dot mine"></i>Yours</span>
              <span><i class="dot pulse"></i>{reducedMotion ? "Thicker line: more calls" : "Moving dots: calls in flight"}</span>
              <span><i class="dot path"></i>Your request</span>
              {#if layout.agents.some((n) => n.lan)}<span>Beside You: your machines on the same network, measured directly.</span>{/if}
              <span>Distance from a coordinator: its round trip to the machine. Size: model slots.</span>
            </div>
          </div>
          <aside class="sp-card details" aria-label="Machine details">
            {#if detail}
              {@const a = detail.agent}
              <h2>{displayName(a, view.selfAgentId)}</h2>
              <span class="badges">
                <span class="sp-pill st-{a.status}">{statusText(a.status)}</span>
                {#if a.mine}<span class="sp-pill yours">Yours</span>{/if}
                {#if detail.sameNetwork}<span class="sp-pill lan">Same network</span>{/if}
                {#if path?.machines.includes(a.id)}<span class="sp-pill yours">Serving you</span>{/if}
              </span>
              <p class="activity">{activityText(a)}</p>
              <dl>
                {#if detail.sameNetwork}
                  <dt>Latency to you</dt><dd>{formatMs(detail.estimateMs)} <span class="est">measured directly on your local network</span></dd>
                {:else}
                  <dt>Latency to you</dt><dd>{formatMs(detail.estimateMs, true)} <span class="est">estimate</span></dd>
                {/if}
                <dt>Region</dt><dd>{regionText(a)}{a.continent ? ` · ${continentName(a.continent)}` : ""}</dd>
                <dt>Class</dt><dd>{a.computeClass}{a.tier ? ` · ${a.tier}` : ""}{a.vramGb ? ` · ${a.vramGb} GB` : ""}</dd>
                <dt>Load</dt><dd>{a.slotsUsed} of {a.slots} slot{a.slots === 1 ? "" : "s"} in use</dd>
                <dt>Coordinator</dt><dd>{coordName(a.coordinatorId)} · {formatMs(a.rttMs)}</dd>
                <dt>Models</dt>
                <dd class="models">
                  {#each a.models as m (m)}<span class="chip" class:active={m === a.activeModel}>{m}</span>{:else}<span class="sp-muted">None reported</span>{/each}
                  {#if a.modelsTotal > a.models.length}<span class="sp-muted">+{a.modelsTotal - a.models.length} more</span>{/if}
                </dd>
              </dl>
            {:else}
              <h2>Select a machine</h2>
              <p class="sp-muted">Hover or select a machine to see its models, class, region, load and how far it is from you.</p>
            {/if}
          </aside>
        </div>
      {:else if mode === "cards"}
        {#if visible.length === 0}
          <div class="sp-card"><div class="sp-row"><span class="sp-muted">{scope === "mine" ? "None of your machines match." : "No machines match these filters."}</span></div></div>
        {:else}
          <ul class="cards" aria-label="Machines, sorted by {SORTS.find(([k]) => k === sortKey)?.[1].toLowerCase()}">
            {#each visible as r (r.agent.id)}
              {@const a = r.agent}
              <li class="sp-card wcard" class:mine={a.mine}>
                <div class="whead">
                  <span class="dot {a.status}" aria-hidden="true"></span>
                  <span class="wname" class:masked={!a.mine}>{displayName(a, view.selfAgentId)}</span>
                  {#if a.mine}<span class="sp-pill yours">Yours</span>{/if}
                  {#if r.sameNetwork}<span class="sp-pill lan">Same network</span>{/if}
                  {#if r.sameNetwork}
                    <span class="lat near-near" title="Measured directly from this computer over your local network">{formatMs(r.estimateMs)}</span>
                  {:else}
                    <span class="lat near-{nearness(r.estimateMs)}" title="Estimated: your round trip to its coordinator plus the coordinator's to the machine">{formatMs(r.estimateMs, true)}</span>
                  {/if}
                </div>
                <div class="wmeta">
                  <span>{statusText(a.status)} · {a.slotsUsed}/{a.slots} slots</span>
                  <span>{regionText(a)}</span>
                  <span>{a.computeClass}{a.tier ? ` · ${a.tier}` : ""}</span>
                  <span>via {coordById.get(a.coordinatorId)?.region ?? hostOf(coordById.get(a.coordinatorId)?.url ?? "")}</span>
                </div>
                <div class="models">
                  {#each a.models.slice(0, 4) as m (m)}<span class="chip" class:active={m === a.activeModel}>{m}</span>{/each}
                  {#if a.modelsTotal > 4}<span class="sp-muted">+{a.modelsTotal - 4}</span>{/if}
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
      {#if view.truncated}<p class="sp-muted">Showing the first {view.agents.length} of {view.totals.agents} machines.</p>{/if}
    </section>

    <section class="sp-group" aria-labelledby="coord-title">
      <h2 class="sp-group-title" id="coord-title">Coordinators</h2>
      <div class="sp-card">
        {#each view.coordinators as c (c.id)}
          <div class="sp-row">
            <span class="sp-dot" class:on={c.reachable} class:err={!c.reachable} aria-hidden="true"></span>
            <div class="sp-text">
              <span class="sp-title">{hostOf(c.url)}{c.self ? " · answering" : ""}</span>
              <span class="sp-desc">{c.region ?? "region unknown"}{c.continent ? ` · ${continentName(c.continent)}` : ""} · {c.reachable ? `${c.agentsOnline} machine${c.agentsOnline === 1 ? "" : "s"} online` : "not reachable right now"}</span>
            </div>
            <span class="sp-desc">Your round trip {formatMs(c.myRttMs)}</span>
          </div>
        {/each}
        {#each view.links as l (l.from + l.to)}
          <div class="sp-row">
            <div class="sp-text">
              <span class="sp-desc">{coordName(l.from)} ↔ {coordName(l.to)} · meshed{l.rttMs !== null ? `, ${l.rttMs} ms apart` : ""}</span>
            </div>
          </div>
        {/each}
      </div>
      <p class="sp-muted footnote">Latency to a machine is an estimate: your round trip to its coordinator (measured from this computer) plus the coordinator's round trip to the machine (measured on its connection). Your own machines on the same local network are pinged directly from this computer and marked "Same network"; other people's machines are never probed. Regions come from where a machine is hosted or was enrolled; no location lookups are made.</p>
    </section>
  {/if}
</div>

<style>
  .sp.world { max-width: 1040px; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
  .stat { padding: 14px 16px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .stat .sp-desc { font-size: var(--fs-xs); color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .notice { padding: 20px; }
  .notice h2 { margin: 0 0 6px; font-size: var(--fs-base); font-weight: 600; }
  .notice p { margin: 0; line-height: var(--lh-ui); }

  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .toolbar .sorts { margin-left: auto; }
  .model-filter { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-sm); color: var(--text-secondary); }
  .model-filter select {
    height: var(--control-md); padding: 0 8px; max-width: 240px; background: var(--bg-input); color: var(--text-primary);
    border: 0.5px solid var(--border-control); border-radius: var(--radius-sm); font: inherit; font-size: var(--fs-sm);
  }

  .graph-wrap { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 10px; align-items: start; }
  @media (max-width: 860px) { .graph-wrap { grid-template-columns: 1fr; } }
  .graph-card { padding: 8px; }
  .graph { display: block; width: 100%; height: auto; max-height: 70vh; }
  .ring { fill: none; stroke: var(--border); stroke-dasharray: 2 4; }
  .ring-label { fill: var(--text-muted); font-size: 10px; }
  .labels text { paint-order: stroke; stroke: var(--bg-surface); stroke-width: 3px; stroke-linejoin: round; pointer-events: none; }
  .node-label { fill: var(--text-secondary); font-size: 10.5px; }
  .node-label.mine { fill: var(--text-primary); font-weight: 600; }
  .node-label.off { display: none; }
  .node-label.off.on { display: inline; fill: var(--text-primary); stroke-width: 4px; }
  .clink { stroke: var(--accent-secondary); stroke-width: 2.5; opacity: 0.7; }
  .clink-label, .you-link-label { fill: var(--text-secondary); font-size: 11px; }
  .lan-link { stroke: var(--green); stroke-width: 1.5; stroke-dasharray: 3 3; }
  .lan-link-label { fill: var(--green); font-size: 10.5px; font-weight: 600; }
  .sp-pill.lan { color: var(--green); border-color: color-mix(in srgb, var(--green) 45%, transparent); }
  .quiet-note { margin: 0; font-size: var(--fs-xs); }
  .you-link { stroke: var(--text-muted); stroke-width: 1.2; stroke-dasharray: 5 5; }
  .spoke { stroke: var(--border-strong); stroke-width: 1; }
  .spoke.lvl-1 { stroke: var(--accent-secondary); stroke-opacity: 0.5; stroke-width: 1.5; }
  .spoke.lvl-2 { stroke: var(--accent-secondary); stroke-opacity: 0.65; stroke-width: 2.25; }
  .spoke.lvl-3 { stroke: var(--accent-secondary); stroke-opacity: 0.8; stroke-width: 3; }
  .clink.lvl-1 { opacity: 0.8; stroke-width: 3; }
  .clink.lvl-2 { opacity: 0.9; stroke-width: 3.75; }
  .clink.lvl-3 { opacity: 1; stroke-width: 4.5; }
  .spoke.yours, .you-link.yours { stroke: var(--accent); stroke-opacity: 1; stroke-width: 2.5; stroke-dasharray: none; }
  .spoke-on { stroke: var(--accent); stroke-width: 2; }
  .beat { stroke: var(--accent-secondary); stroke-width: 5; stroke-opacity: 0; stroke-linecap: round; }
  .glow { fill: color-mix(in srgb, var(--accent-secondary) 16%, transparent); stroke: color-mix(in srgb, var(--accent-secondary) 35%, transparent); stroke-width: 1; }
  .pulse { fill: var(--accent-secondary); stroke: var(--bg-surface); stroke-width: 1; }
  .pulse.yours { fill: var(--accent); }
  .pulse.faint { fill-opacity: 0.45; stroke-opacity: 0.45; }
  .node .serving-ring { fill: none; stroke: var(--accent); stroke-width: 2; stroke-dasharray: 3 2; }
  @media (prefers-reduced-motion: reduce) { .pulses, .beat { display: none; } }
  .dot.pulse { width: 6px; height: 6px; background: var(--accent-secondary); }
  .dot.path { width: 14px; height: 3px; border-radius: 2px; background: var(--accent); }
  .live { font-weight: 600; color: var(--text-primary); }
  .activity { font-size: var(--fs-xs); color: var(--text-primary); }
  .hub circle { fill: var(--accent-secondary); stroke: var(--bg-surface); stroke-width: 3; }
  .hub-down circle { fill: var(--text-muted); }
  .hub-region { fill: var(--on-accent); font-size: 12px; font-weight: 700; letter-spacing: 0.04em; }
  .hub-host { fill: var(--text-primary); font-size: 11px; font-weight: 500; }
  .node { cursor: pointer; outline: none; }
  /* Machines by hardware kind (--hw-* tokens, a shape each); a yellow edge while busy, faded when not seen lately. */
  .node :global(.wv-shape), .kmark :global(.wv-shape) { stroke: var(--bg-surface); stroke-width: 1.5; fill: var(--hw-cpu); }
  .k-gpu :global(.wv-shape), .k-api :global(.wv-shape) { fill: var(--hw-gpu); }
  .k-apple :global(.wv-shape) { fill: var(--hw-apple); }
  .node.st-busy :global(.wv-shape) { stroke: var(--yellow); stroke-width: 2.5; }
  .node.st-stale :global(.wv-shape) { fill-opacity: 0.35; }
  .kmark { flex: none; overflow: visible; }
  .kmark :global(.wv-shape) { stroke: none; }
  .node .mine-ring { fill: none; stroke: var(--text-primary); stroke-width: 2; }
  .node.selected :global(.wv-shape), .node:focus-visible :global(.wv-shape) { stroke: var(--text-primary); stroke-width: 3; }
  .you circle { fill: var(--text-primary); stroke: var(--bg-surface); stroke-width: 3; }
  .you-label { fill: var(--text-primary); font-size: 11px; font-weight: 600; }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 6px 8px 2px; font-size: var(--fs-2xs); color: var(--text-secondary); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--text-muted); }
  .dot.idle { background: var(--green); }
  .dot.busy { background: none; box-shadow: inset 0 0 0 2px var(--yellow); }
  .dot.mine { background: none; box-shadow: inset 0 0 0 2px var(--text-primary); }

  .details { padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
  .details h2 { margin: 0; font-size: var(--fs-base); font-weight: 600; font-family: var(--font-mono); word-break: break-all; }
  .details p { margin: 0; line-height: var(--lh-ui); }
  .badges { display: flex; gap: 6px; }
  .details dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; font-size: var(--fs-xs); }
  .details dt { color: var(--text-secondary); }
  .details dd { margin: 0; color: var(--text-primary); min-width: 0; }
  .est { color: var(--text-secondary); }
  .sp-pill.st-idle { color: var(--green); border-color: color-mix(in srgb, var(--green) 40%, transparent); }
  .sp-pill.st-busy { color: var(--text-primary); border-color: color-mix(in srgb, var(--yellow) 60%, transparent); }
  .sp-pill.yours { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
  .models { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .chip { padding: 1px 7px; border-radius: 999px; font-size: var(--fs-2xs); font-family: var(--font-mono); background: var(--bg-base); border: 0.5px solid var(--border); color: var(--text-secondary); }
  .chip.active { color: var(--text-primary); border-color: var(--border-strong); }

  .cards { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
  .wcard { padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
  .wcard.mine { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
  .whead { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .wname { font-size: var(--fs-sm); font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .wname.masked { font-family: var(--font-mono); font-weight: 500; }
  .lat { margin-left: auto; font-size: var(--fs-xs); font-variant-numeric: tabular-nums; color: var(--text-secondary); white-space: nowrap; }
  .lat.near-near { color: var(--green); }
  .wmeta { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: var(--fs-xs); color: var(--text-secondary); }
  .footnote { margin: 4px 4px 0; line-height: var(--lh-ui); }
  .sp-group-title { margin: 0; }
</style>
