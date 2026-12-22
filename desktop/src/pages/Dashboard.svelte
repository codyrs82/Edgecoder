<script lang="ts">
  import {
    getHealth,
    getStatus,
    getDashboardOverview,
    getSystemMetrics,
    backendReady,
    isRemoteMode,
    localAgentStatus,
    retryLocalAgent,
  } from "../lib/api";
  import { agentStatusMessage } from "../lib/agent-status";
  import { formatUptime } from "../lib/format";
  import StatCard from "../components/StatCard.svelte";
  import ErrorBanner from "../components/ErrorBanner.svelte";
  import ServiceNotice from "../components/ServiceNotice.svelte";
  import { inDesktopShell, serviceStatus } from "../lib/service-status";
  import Skeleton from "../components/Skeleton.svelte";
  import Sparkline from "../components/Sparkline.svelte";
  import { counterDeltas, pushSample } from "../lib/charts";

  import type {
    HealthRuntime,
    CoordinatorStatus,
    DashboardOverview,
    SystemMetrics,
  } from "../lib/types";

  interface Props {
    /** Optional external refresh trigger (unused for now). */
    refreshKey?: number;
  }
  let { refreshKey = 0 }: Props = $props();

  // ---------------------------------------------------------------------------
  // Core data
  // ---------------------------------------------------------------------------

  let health = $state<HealthRuntime | null>(null);
  let status = $state<CoordinatorStatus | null>(null);
  let overview = $state<DashboardOverview | null>(null);
  let metrics = $state<SystemMetrics | null>(null);
  let metricsSupported: boolean = $state(true);

  let loading: boolean = $state(true);
  let error: string = $state("");

  // ---------------------------------------------------------------------------
  // Throughput chart state (Section D)
  // ---------------------------------------------------------------------------

  const MAX_HISTORY = 30;
  let resultsHistory: number[] = $state([]);
  let deltas: number[] = $derived(counterDeltas(resultsHistory));
  let queueHistory: number[] = $state([]);
  let cpuHistory: number[] = $state([]);
  let memHistory: number[] = $state([]);

  // ---------------------------------------------------------------------------
  // Derived convenience values
  // ---------------------------------------------------------------------------

  let nodeOnline: boolean = $derived(health?.ok ?? false);
  let providerName: string = $derived(health?.coordinator?.provider ?? "---");
  let agentCount: number = $derived(status?.agents ?? 0);
  let queuedTasks: number = $derived(status?.queued ?? 0);
  let completedResults: number = $derived(status?.results ?? 0);

  let ollamaVersion: string = $derived(
    health?.ollama?.reachable ? (health.ollama.version ? `v${health.ollama.version}` : "Reachable") : "Unreachable"
  );
  let ollamaReachable: boolean = $derived(health?.ollama?.reachable ?? false);
  let activeModel: string = $derived(overview?.activeModel ?? "---");
  let modelCount: number = $derived(health?.ollama?.modelCount ?? 0);
  let uptimeFormatted: string = $derived(
    overview ? formatUptime(overview.uptimeSeconds) : "---"
  );
  let memoryMB: string = $derived(
    overview ? `${overview.memoryMB} MB` : "---"
  );

  // System resources derived
  let cpuPercent: number = $derived(metrics?.cpu_usage_percent ?? 0);
  let memUsedGB: string = $derived(
    metrics ? (metrics.memory_used_mb / 1024).toFixed(1) : "0"
  );
  let memTotalGB: string = $derived(
    metrics ? (metrics.memory_total_mb / 1024).toFixed(1) : "0"
  );
  let memPercent: number = $derived(
    metrics && metrics.memory_total_mb > 0
      ? (metrics.memory_used_mb / metrics.memory_total_mb) * 100
      : 0
  );
  let diskUsedGB: string = $derived(
    metrics ? metrics.disk_used_gb.toFixed(1) : "0"
  );
  let diskTotalGB: string = $derived(
    metrics ? metrics.disk_total_gb.toFixed(1) : "0"
  );
  let diskPercent: number = $derived(
    metrics && metrics.disk_total_gb > 0
      ? (metrics.disk_used_gb / metrics.disk_total_gb) * 100
      : 0
  );

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  let noLocalAgent = $state(false);
  // #72: shown when :4301 is held by a process EdgeCoder didn't start.
  let agentPortError = $state("");

  async function retryAgent() {
    await retryLocalAgent();
    await refreshCoreData();
  }

  async function refreshCoreData() {
    await backendReady;
    const agentStatus = await localAgentStatus();
    agentPortError = agentStatusMessage(agentStatus) ?? "";
    if (isRemoteMode()) {
      noLocalAgent = true;
      loading = false;
      return;
    }
    noLocalAgent = false;
    try {
      const [h, s, o] = await Promise.all([
        getHealth(),
        getStatus(),
        getDashboardOverview(),
      ]);
      health = h;
      status = s;
      overview = o;
      error = "";
      loading = false;

      // Track results history for throughput chart
      resultsHistory = pushSample(resultsHistory, s.results, MAX_HISTORY);
      queueHistory = pushSample(queueHistory, s.queued, MAX_HISTORY);
    } catch (e) {
      error = e instanceof Error ? e.message : "Connection failed";
      loading = false;
    }
  }

  async function refreshMetrics() {
    const m = await getSystemMetrics();
    if (m === null) {
      metricsSupported = false;
    } else {
      metrics = m;
      cpuHistory = pushSample(cpuHistory, m.cpu_usage_percent, MAX_HISTORY);
      if (m.memory_total_mb > 0) {
        memHistory = pushSample(memHistory, (m.memory_used_mb / m.memory_total_mb) * 100, MAX_HISTORY);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Polling effects
  // ---------------------------------------------------------------------------

  // Core data poll: every 5 seconds
  $effect(() => {
    // Re-run when refreshKey changes (allows parent to force refresh)
    void refreshKey;

    refreshCoreData();
    const interval = setInterval(refreshCoreData, 5000);
    return () => clearInterval(interval);
  });

  // System metrics poll: every 3 seconds
  $effect(() => {
    refreshMetrics();
    const interval = setInterval(refreshMetrics, 3000);
    return () => clearInterval(interval);
  });
</script>

<div class="dashboard" aria-busy={loading}>
  <h1 class="page-title">Dashboard</h1>

  {#if $serviceStatus.phase !== "ready" || (noLocalAgent && inDesktopShell())}
    <!-- The desktop app starts (and restarts) its own local service: never ask whether it runs. -->
    <ServiceNotice starting={noLocalAgent} />
  {:else if noLocalAgent}
    <div class="info-banner" role="status">Dashboard metrics come from EdgeCoder on your computer. Open this page in the EdgeCoder desktop app.</div>
  {:else if error}
    <ErrorBanner message={error} onRetry={refreshCoreData} />
  {/if}
  {#if agentPortError}
    <ErrorBanner message={agentPortError} onRetry={retryAgent} />
  {/if}

  {#if loading && !noLocalAgent}
    <!-- Loading skeleton -->
    <section class="section">
      <h2 class="section-title">Connection & Status</h2>
      <div class="card-row">
        {#each Array(5) as _}
          <div class="card-slot"><Skeleton lines={2} height="1.4rem" /></div>
        {/each}
      </div>
    </section>
    <section class="section">
      <h2 class="section-title">Ollama Details</h2>
      <div class="card-row">
        {#each Array(5) as _}
          <div class="card-slot"><Skeleton lines={2} height="1.4rem" /></div>
        {/each}
      </div>
    </section>
  {:else if !error}
    <!-- ================================================================= -->
    <!-- Section A: Connection & Status                                     -->
    <!-- ================================================================= -->
    <section class="section">
      <h2 class="section-title">Connection & Status</h2>
      <div class="card-row">
        <StatCard
          label="Node Status"
          value={nodeOnline ? "Online" : "Offline"}
          color={nodeOnline ? "var(--green)" : "var(--red)"}
        />
        <StatCard label="Provider" value={providerName} />
        <StatCard label="Connected Agents" value={agentCount} />
        <StatCard label="Queued Tasks" value={queuedTasks}>
          {#if queueHistory.length >= 2}<Sparkline values={queueHistory} label="Queued tasks" height={28} />{/if}
        </StatCard>
        <StatCard label="Completed Results" value={completedResults} />
      </div>
    </section>

    <!-- ================================================================= -->
    <!-- Section B: Ollama Details                                          -->
    <!-- ================================================================= -->
    <section class="section">
      <h2 class="section-title">Ollama Details</h2>
      <div class="card-row">
        <StatCard
          label="Ollama Version"
          value={ollamaVersion}
          color={ollamaReachable ? "var(--green)" : "var(--red)"}
        />
        <StatCard label="Active Model" value={activeModel} />
        <StatCard label="Models Installed" value={modelCount} />
        <StatCard label="Uptime" value={uptimeFormatted} />
        <StatCard label="Service Memory" value={memoryMB} />
      </div>
    </section>

    <!-- ================================================================= -->
    <!-- Section C: System Resources                                        -->
    <!-- ================================================================= -->
    <section class="section">
      <h2 class="section-title">System Resources</h2>
      {#if metricsSupported}
        <div class="card-row">
          <StatCard
            label="CPU"
            value="{cpuPercent.toFixed(1)}%"
            progress={cpuPercent}
          >
            {#if cpuHistory.length >= 2}<Sparkline values={cpuHistory} label="CPU usage" unit="%" yMax={100} />{/if}
          </StatCard>
          <StatCard
            label="Memory"
            value="{memUsedGB} / {memTotalGB} GB"
            progress={memPercent}
          >
            {#if memHistory.length >= 2}<Sparkline values={memHistory} label="Memory usage" unit="%" yMax={100} />{/if}
          </StatCard>
          <StatCard
            label="Disk"
            value="{diskUsedGB} / {diskTotalGB} GB"
            progress={diskPercent}
          />
        </div>
      {:else}
        <div class="placeholder-card">
          <span class="placeholder-icon">&#x1F4BB;</span>
          <p>System metrics are only available when running inside Tauri.</p>
          <p class="placeholder-hint">Run the desktop app to see CPU, memory, and disk usage.</p>
        </div>
      {/if}
    </section>

    <!-- ================================================================= -->
    <!-- Section D: Throughput Chart                                         -->
    <!-- ================================================================= -->
    <section class="section">
      <h2 class="section-title">Throughput</h2>
      <div class="chart-card">
        {#if deltas.length >= 2}
          <Sparkline values={deltas} label="Completed results per 5 s interval" height={80} />
          <div class="chart-legend">
            <span class="legend-label">Results / 5s interval</span>
            <span class="legend-value">{deltas[deltas.length - 1]} latest</span>
          </div>
        {:else}
          <div class="chart-placeholder" role="status">
            <p>Collecting data&hellip; ({resultsHistory.length}/{MAX_HISTORY} samples)</p>
          </div>
        {/if}
      </div>
    </section>
  {/if}
</div>

<style>
  .dashboard {
    padding: 1.5rem;
    max-width: 1200px;
    margin: 0 auto;
  }

  .page-title {
    font-size: 1.8rem;
    font-weight: 700;
    margin-bottom: 1.5rem;
    color: var(--text-primary);
  }

  .section {
    margin-bottom: 2rem;
  }

  .section-title {
    font-size: 1rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-secondary);
    margin-bottom: 0.75rem;
  }

  .card-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 1rem;
  }

  .card-slot {
    background: var(--bg-surface);
    padding: 1.2rem;
    border-radius: 8px;
  }

  /* ---- Section C placeholder ---- */
  .placeholder-card {
    background: var(--bg-surface);
    padding: 2rem;
    border-radius: 8px;
    text-align: center;
    color: var(--text-secondary);
  }

  .placeholder-icon {
    font-size: 2rem;
    display: block;
    margin-bottom: 0.5rem;
  }

  .placeholder-hint {
    font-size: 0.8rem;
    margin-top: 0.25rem;
    color: var(--text-muted);
  }

  /* ---- Section D chart ---- */
  .chart-card {
    background: var(--bg-surface);
    padding: 1.2rem;
    border-radius: 8px;
  }

  .chart-legend {
    display: flex;
    justify-content: space-between;
    margin-top: 0.5rem;
    font-size: 0.8rem;
    color: var(--text-secondary);
  }

  .legend-value {
    font-weight: 600;
    color: var(--accent);
  }

  .chart-placeholder {
    text-align: center;
    padding: 1.5rem;
    color: var(--text-secondary);
    font-size: 0.9rem;
  }
  .info-banner { display: flex; align-items: center; background: color-mix(in srgb, var(--accent-secondary) 10%, transparent); color: var(--accent-secondary); padding: 0.75rem 1rem; border-radius: 8px; margin-bottom: 1rem; font-size: 0.9rem; }
</style>
