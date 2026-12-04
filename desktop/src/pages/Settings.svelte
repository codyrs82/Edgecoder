<script lang="ts">
  import AgentPausedNotice from "../components/AgentPausedNotice.svelte";
  import { computeOverview, getIdentity, getDashboardOverview, getModelList, backendReady, isRemoteMode, getProjectsFolder, setProjectsFolder, portalWebUrl, getCliStatus, installCliTool, getBleOfflineSetting, setBleOfflineSetting, listBleNearby, startBlePair, listBlePairIncoming, confirmBlePair, type BlePairIncoming, type CliStatus, type ProjectsFolder, type BleOfflineSetting, type BleNearbyDevice } from "../lib/api";
  import { loadSettings, saveSetting } from "../lib/stores";
  import { coordinatorUrl as currentCoordinatorUrl, portalUrl as currentPortalUrl, setEndpoint, resetEndpoints, syncEndpointsToShell, testEndpoint, validateEndpointUrl, defaultEndpoints, type EndpointKind } from "../lib/endpoints";
  import { checkForUpdate, onUpdateStatus, downloadAndInstall, autoUpdateEnabled, type UpdateStatus } from "../lib/updater";
  import { autoRestartEnabled, setAutoRestartEnabled } from "../lib/auto-restart";
  import { autoRestart } from "../lib/auto-restart-app";
  import type { NodeIdentity } from "../lib/types";
  import { getThemePreference, setTheme, type ThemePreference } from "../lib/theme";
  import Select from "../components/ui/Select.svelte";
  import { notify } from "../lib/toast";
  import FrontierKeys from "../components/FrontierKeys.svelte";
  import PermissionSettings from "../components/PermissionSettings.svelte";
  import SandboxSettings from "../components/SandboxSettings.svelte";
  import CheckoutSettings from "../components/CheckoutSettings.svelte";
  import HelpersSettings from "../components/HelpersSettings.svelte";
  import CompactSettings from "../components/CompactSettings.svelte";
  import CostAskSettings from "../components/CostAskSettings.svelte";
  import CommunityModelsSettings from "../components/CommunityModelsSettings.svelte";
  import { setWebAutoDefault, webAutoDefault } from "../lib/web-tool";
  import ChatE2ESettings from "../components/ChatE2ESettings.svelte";
  import CloudFailoverSettings from "../components/CloudFailoverSettings.svelte";
  import { chatE2EAvailable } from "../lib/chat-e2e-app";
  import OssLicenses from "../components/OssLicenses.svelte";
  // End-to-end encryption for synced chats (docs/chat-e2e.md): hidden unless a build or dev switch shows it.
  const showChatE2E = chatE2EAvailable();

  /** Open a portal page (the Bluetooth explainer) in the browser. */
  async function openPortalPage(path: string) {
    const url = portalWebUrl(path);
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
    } catch {
      window.open(url, "_blank", "noopener");
    }
  }

  // App version
  let appVersion = $state("—");
  (async () => {
    try {
      const { getVersion } = await import("@tauri-apps/api/app");
      appVersion = await getVersion();
    } catch {
      appVersion = "dev";
    }
  })();

  // Web in chat (docs/web-tool.md): automatic by default; each chat can turn it off from the composer.
  let webAuto = $state(webAutoDefault());
  function toggleWebAuto() {
    webAuto = !webAuto;
    setWebAutoDefault(webAuto);
  }

  // Update state
  let updateStatus: UpdateStatus = $state({ state: "idle" });
  const updatesOn = autoUpdateEnabled();
  let restartAuto = $state(autoRestartEnabled());
  function toggleAutoRestart() {
    restartAuto = !restartAuto;
    setAutoRestartEnabled(restartAuto);
    void autoRestart.evaluate();
  }

  $effect(() => {
    return onUpdateStatus((s) => { updateStatus = s; });
  });

  function handleCheckUpdate() {
    checkForUpdate();
  }

  function handleInstallUpdate() {
    downloadAndInstall();
  }

  // Local model info
  let activeModel = $state("—");
  let ollamaStatus = $state("Checking...");
  let installedModels = $state<string[]>([]);

  // --- Reactive state ---
  // #35: coordinator / portal endpoints (endpoints.ts), with Test connection and Reset.
  let coordinatorUrl = $state(currentCoordinatorUrl());
  let portalUrl = $state(currentPortalUrl());
  let endpointError = $state("");
  let endpointTest: Record<EndpointKind, "idle" | "testing" | "ok" | "fail"> = $state({ coordinator: "idle", portal: "idle" });
  const endpointDefaults = defaultEndpoints();
  // #138: the window's CSP only picks up a changed host after a restart (the shell adds it at launch).
  let endpointRestartNeeded = $state(false);
  async function applyEndpointsToShell() {
    try {
      endpointRestartNeeded = await syncEndpointsToShell();
    } catch (e) {
      endpointError = e instanceof Error ? e.message : String(e);
    }
  }
  async function restartForEndpoints() {
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  }
  // Overrides saved before #138 reach the shell too.
  void applyEndpointsToShell();

  async function handleTestEndpoint(kind: EndpointKind) {
    endpointTest[kind] = "testing";
    endpointTest[kind] = (await testEndpoint(kind, kind === "coordinator" ? coordinatorUrl : portalUrl)) ? "ok" : "fail";
  }

  function handleResetEndpoints() {
    resetEndpoints();
    coordinatorUrl = currentCoordinatorUrl();
    portalUrl = currentPortalUrl();
    endpointError = "";
    endpointTest = { coordinator: "idle", portal: "idle" };
    void applyEndpointsToShell();
  }
  let maxConcurrentTasks = $state(1);
  let cpuCapPercent = $state(50);
  let idleOnly = $state(true);
  let bleEnabled = $state(true);
  let bleSaving = $state(false);
  let bleNote = $state("");

  // Bluetooth mesh (docs/bluetooth-mesh.md): the app keeps the choice and restarts its agent with it.
  $effect(() => {
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<{ bleEnabled: boolean }>("get_agent_settings"))
      .then((s) => (bleEnabled = s.bleEnabled))
      .catch(() => (bleNote = "Only available in the desktop app."));
  });

  async function setBle(on: boolean) {
    bleSaving = true;
    bleNote = "";
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const s = await invoke<{ bleEnabled: boolean }>("set_agent_ble", { enabled: on });
      bleEnabled = s.bleEnabled;
      bleNote = on ? "Saved. The agent is restarting with Bluetooth on (macOS may ask to allow Bluetooth)." : "Saved. The agent is restarting with Bluetooth off.";
    } catch (e) {
      bleEnabled = !on;
      bleNote = `Couldn't save: ${(e as Error).message ?? e}`;
    } finally {
      bleSaving = false;
    }
  }

  // "Use my nearby devices over Bluetooth when offline" (src/mesh/ble/ble-offline-consent.ts): on by
  // default, but only devices allowed here are ever sent a bot's prompt. Applies at once.
  let bleOffline = $state<BleOfflineSetting>({ enabled: true, devices: [] });
  let bleNearby = $state<BleNearbyDevice[]>([]);
  /** Allowed devices nearby that now advertise a different key than the one pinned: skipped. */
  let bleMismatch = $state<string[]>([]);
  let bleOfflineNote = $state("");
  let bleOfflineSaving = $state(false);
  $effect(() => {
    getBleOfflineSetting().then((s) => (bleOffline = normalBleOffline(s))).catch(() => {});
    void refreshBleNearby();
    // Another device's user tapped Allow for this computer: show its code here to confirm.
    const poll = () => listBlePairIncoming().then((r) => (blePairIncoming = Array.isArray(r?.incoming) ? r.incoming : [])).catch(() => {});
    void poll();
    const t = setInterval(poll, 3000);
    return () => clearInterval(t);
  });
  /** The setting as the server sent it, or the default (on, nothing allowed) for anything else (an older server). */
  function normalBleOffline(s: Partial<BleOfflineSetting> | null | undefined): BleOfflineSetting {
    return { enabled: s?.enabled !== false, devices: Array.isArray(s?.devices) ? s.devices : [] };
  }
  async function refreshBleNearby() {
    try {
      const r = await listBleNearby();
      const peers = Array.isArray(r?.peers) ? r.peers : [];
      bleNearby = peers.filter((p) => !p.pinned);
      bleMismatch = peers.filter((p) => p.pinned && p.keyMatches === false).map((p) => p.name);
      if (!r?.available) bleOfflineNote = "Nearby devices show here while this computer's agent runs with Bluetooth on.";
    } catch {
      bleNearby = [];
    }
  }
  async function saveBleOffline(next: BleOfflineSetting) {
    const before = bleOffline;
    bleOffline = next;
    bleOfflineSaving = true;
    bleOfflineNote = "";
    try {
      bleOffline = normalBleOffline(await setBleOfflineSetting(next));
      await refreshBleNearby();
    } catch (e) {
      bleOffline = before;
      bleOfflineNote = `Couldn't save: ${(e as Error).message ?? e}`;
    } finally {
      bleOfflineSaving = false;
    }
  }
  /** The name typed for each nearby device before allowing it (shown as "Over Bluetooth: <name>"). */
  let bleNameDraft = $state<Record<string, string>>({});
  // Allowing pins the key the device advertises now: prompts are sealed to it, and a device that
  // later shows another key is skipped (src/mesh/ble/ble-seal.ts).
  // Allow first runs the pairing exchange (src/mesh/ble/ble-pair.ts) so both screens show the same
  // code; the key saved is the one the exchange proved. A device without it is allowed without a code.
  type BlePairStep = { agentId: string; state: "pairing" } | { agentId: string; state: "code"; pairId: string; code: string } | { agentId: string; state: "nocode" } | { agentId: string; state: "error"; message: string };
  let blePair = $state<BlePairStep | null>(null);
  let blePairIncoming = $state<BlePairIncoming[]>([]);
  async function allowBleDevice(d: BleNearbyDevice) {
    if (!d.sealKey) return;
    if (!d.pair) {
      blePair = { agentId: d.agentId, state: "nocode" };
      return;
    }
    blePair = { agentId: d.agentId, state: "pairing" };
    try {
      const r = await startBlePair(d.agentId);
      if (r.ok) blePair = { agentId: d.agentId, state: "code", pairId: r.pairId, code: r.code };
      else if (r.error === "unsupported") blePair = { agentId: d.agentId, state: "nocode" };
      else blePair = { agentId: d.agentId, state: "error", message: r.error === "mismatch" ? "The code didn't check out, so it wasn't allowed. Try again." : "Couldn't get a code from it. Try again." };
    } catch {
      blePair = { agentId: d.agentId, state: "error", message: "Couldn't get a code from it. Try again." };
    }
  }
  async function confirmBlePairing(pairId: string, accept: boolean, name?: string) {
    bleOfflineSaving = true;
    bleOfflineNote = "";
    try {
      bleOffline = normalBleOffline(await confirmBlePair(pairId, accept, name));
      await refreshBleNearby();
    } catch (e) {
      bleOfflineNote = (e as Error).message || "Couldn't save.";
    } finally {
      bleOfflineSaving = false;
      blePair = null;
      blePairIncoming = blePairIncoming.filter((x) => x.pairId !== pairId);
    }
  }
  // Code from your phone (src/common/code-relay.ts): the app keeps the choice and restarts its agent
  // with AGENT_CODE_RELAY. Off by default.
  type CodeRelay = "off" | "view" | "on";
  let codeRelay = $state<CodeRelay>("off");
  let codeRelaySaving = $state(false);
  let codeRelayNote = $state("");
  $effect(() => {
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<{ codeRelay?: string }>("get_agent_settings"))
      .then((s) => (codeRelay = s.codeRelay === "view" || s.codeRelay === "on" ? s.codeRelay : "off"))
      .catch(() => (codeRelayNote = "Only available in the desktop app."));
  });

  async function setCodeRelay(mode: CodeRelay) {
    const before = codeRelay;
    codeRelaySaving = true;
    codeRelayNote = "";
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const s = await invoke<{ codeRelay: string }>("set_agent_code_relay", { mode });
      codeRelay = s.codeRelay === "view" || s.codeRelay === "on" ? s.codeRelay : "off";
      codeRelayNote = mode === "off" ? "Saved. The agent is restarting; your phone no longer sees this Mac's sessions." : mode === "view" ? "Saved. The agent is restarting; your phone can see sessions but not drive them." : "Saved. The agent is restarting; your phone can start and drive sessions in trusted projects.";
    } catch (e) {
      codeRelay = before;
      codeRelayNote = `Couldn't save: ${(e as Error).message ?? e}`;
    } finally {
      codeRelaySaving = false;
    }
  }

  // Auto and Full access from the web and iPhone (security audit A5): off unless turned on here.
  let remoteElevation = $state(false);
  let remoteElevationSaving = $state(false);
  let remoteElevationNote = $state("");
  $effect(() => {
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<{ remoteElevation?: boolean }>("get_agent_settings"))
      .then((s) => (remoteElevation = s.remoteElevation === true))
      .catch(() => undefined);
  });
  async function setRemoteElevation(enabled: boolean) {
    const before = remoteElevation;
    remoteElevationSaving = true;
    remoteElevationNote = "";
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const s = await invoke<{ remoteElevation?: boolean }>("set_agent_remote_elevation", { enabled });
      remoteElevation = s.remoteElevation === true;
      remoteElevationNote = "Saved.";
    } catch (e) {
      remoteElevation = before;
      remoteElevationNote = `Couldn't save: ${(e as Error).message ?? e}`;
    } finally {
      remoteElevationSaving = false;
    }
  }

  // Token test state

  // Identity state
  let identity: NodeIdentity | null = $state(null);
  let identityError = $state("");

  // Save feedback

  // Clipboard feedback
  let copiedKey = $state(false);
  let copiedTimeout: ReturnType<typeof setTimeout> | undefined = $state(undefined);

  // Derived: truncated public key
  let truncatedKey = $derived.by(() => {
    const pem = identity?.publicKeyPem;
    if (!pem) return "";
    return pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, "").slice(0, 40);
  });

  // Load settings + identity on mount
  $effect(() => {
    const s = loadSettings();
    maxConcurrentTasks = s.maxConcurrentTasks;
    cpuCapPercent = s.cpuCapPercent;
    idleOnly = s.idleOnly;

    backendReady.then(() => {
      if (isRemoteMode()) {
        identityError = "This computer's identity shows once EdgeCoder's local service is up.";
        ollamaStatus = "Waiting for EdgeCoder's local service";
        return;
      }
      getIdentity()
        .then((id) => {
          identity = id;
          identityError = "";
        })
        .catch((e) => {
          identityError = e instanceof Error ? e.message : "Failed to load identity";
        });
      getDashboardOverview()
        .then((o) => {
          activeModel = o.activeModel || "None";
          ollamaStatus = o.ollamaHealthy ? "Running" : "Not running";
        })
        .catch(() => {
          ollamaStatus = "Unreachable";
        });
      getModelList()
        .then((models) => {
          installedModels = models.filter((m: any) => m.installed).map((m: any) => m.modelId);
        })
        .catch(() => {});
    });
  });

  // Which coordinator this computer is connected through: the agent's steering pick (signed registry,
  // lowest latency) when there is one, else the coordinator the account summary came from.
  type MeshStatus = { url: string; machines: number; agents: number; region: string | null; latencyMs: number | null; steered: boolean; fallbackReason: string | null };
  let meshStatus = $state<"loading" | MeshStatus | null>("loading");
  let meshPaused = $state<{ reason: string; agentId?: string } | null>(null);
  $effect(() => {
    computeOverview()
      .then((ov) => {
        meshPaused = ov.paused ? { reason: ov.paused.reason, agentId: ov.selfAgentId } : null;
        const a = ov.account;
        const s = ov.steering ?? null;
        const url = s?.source === "registry" ? s.url : a?.coordinator?.url;
        meshStatus = url && a
          ? {
              url,
              machines: (a.machines ?? []).filter((m) => m.online).length,
              agents: a.networkAgents ?? 0,
              region: s?.source === "registry" ? s.region ?? null : null,
              latencyMs: s?.source === "registry" ? s.latencyMs ?? null : null,
              steered: s?.source === "registry",
              fallbackReason: s?.source === "fallback" ? s.reason : null,
            }
          : null;
      })
      .catch(() => (meshStatus = null));
  });

  // Copy public key to clipboard
  async function copyPublicKey() {
    if (!identity?.publicKeyPem) return;
    try {
      await navigator.clipboard.writeText(identity.publicKeyPem);
      copiedKey = true;
      if (copiedTimeout) clearTimeout(copiedTimeout);
      copiedTimeout = setTimeout(() => { copiedKey = false; }, 2000);
    } catch {
      // Clipboard API may not be available
    }
  }

  // Save all settings
  function save() {
    endpointError = "";
    for (const [kind, value] of [["coordinator", coordinatorUrl], ["portal", portalUrl]] as const) {
      if (value.trim() && !validateEndpointUrl(value)) {
        endpointError = `Invalid ${kind} URL: use https:// (http:// only for 127.0.0.1 or localhost)`;
        return;
      }
    }
    setEndpoint("coordinator", coordinatorUrl === endpointDefaults.coordinator ? "" : coordinatorUrl);
    setEndpoint("portal", portalUrl === endpointDefaults.portal ? "" : portalUrl);
    void applyEndpointsToShell();
    saveSetting("maxConcurrentTasks", String(maxConcurrentTasks));
    saveSetting("cpuCapPercent", String(cpuCapPercent));
    saveSetting("idleOnly", String(idleOnly));

    notify("Settings saved", "success", "settings-saved");
  }
  let themePref = $state<ThemePreference>(getThemePreference());

  // Projects folder: where new projects and connected repositories go (default ~/EdgeCoder).
  let projectsFolder = $state<ProjectsFolder | null>(null);
  let projectsFolderDraft = $state("");
  let projectsFolderMsg = $state<{ ok: boolean; text: string } | null>(null);
  backendReady.then(() => getProjectsFolder()).then((f) => { projectsFolder = f; projectsFolderDraft = f.path; }).catch(() => {});
  async function saveProjectsFolder(path: string) {
    projectsFolderMsg = null;
    try {
      const f = await setProjectsFolder(path);
      projectsFolder = { ...projectsFolder, ...f };
      projectsFolderDraft = f.path;
      projectsFolderMsg = { ok: true, text: "Saved" };
    } catch (e) {
      projectsFolderMsg = { ok: false, text: (e as Error).message };
    }
  }
  // Command-line tool: `edgecoder code` in any terminal, run with the app's own Node.
  let cli = $state<CliStatus | null>(null);
  let cliMsg = $state<{ ok: boolean; text: string } | null>(null);
  let cliBusy = $state(false);
  backendReady.then(() => getCliStatus()).then((s) => (cli = s)).catch(() => {});
  async function installCli() {
    cliBusy = true;
    cliMsg = null;
    try {
      const r = await installCliTool();
      cliMsg = { ok: true, text: r.message };
      cli = await getCliStatus().catch(() => cli);
    } catch (e) {
      cliMsg = { ok: false, text: (e as Error).message };
    } finally {
      cliBusy = false;
    }
  }

  async function chooseProjectsFolder() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ directory: true, title: "Choose your projects folder", defaultPath: projectsFolder?.path });
      if (typeof picked === "string") await saveProjectsFolder(picked);
    } catch (e) {
      projectsFolderMsg = { ok: false, text: (e as Error).message };
    }
  }
  let showLicenses = $state(false);
</script>

<!-- Cursor-style: a title, then groups of rows in cards (title and one-line description on the
     left, the control on the right); styles in styles/settings-page.css. -->
<div class="sp general">
  <h1>General</h1>

  <section class="sp-group" aria-labelledby="gen-appearance">
    <h2 class="sp-group-title" id="gen-appearance">Appearance</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Theme</span>
          <span class="sp-desc">Light, dark, or follow the system setting.</span>
        </div>
        <div class="sp-controls">
          <Select
            ariaLabel="Theme"
            bind:value={themePref}
            onChange={(v) => setTheme(v)}
            options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]}
          />
        </div>
      </div>
    </div>
  </section>

  <section class="sp-group" aria-labelledby="gen-projects">
    <h2 class="sp-group-title" id="gen-projects">Projects</h2>
    <div class="sp-card">
      <div class="sp-row stack">
        <div class="sp-text">
          <span class="sp-title">Projects folder</span>
          <span class="sp-desc">
            {#if projectsFolderMsg && !projectsFolderMsg.ok}{projectsFolderMsg.text}
            {:else if projectsFolder?.source === "env"}Set by EDGECODER_PROJECTS_DIR on this machine.
            {:else}New projects and connected repositories go here, one folder per repository. Created when first used.{/if}
          </span>
        </div>
        <div class="sp-inline">
          <input type="text" class="grow" aria-label="Projects folder" bind:value={projectsFolderDraft} placeholder="~/EdgeCoder" disabled={projectsFolder?.source === "env"} onkeydown={(e) => { if (e.key === "Enter") void saveProjectsFolder(projectsFolderDraft); }} />
          {#if projectsFolderDraft.trim() && projectsFolderDraft !== projectsFolder?.path}
            <button class="primary" onclick={() => void saveProjectsFolder(projectsFolderDraft)}>Save</button>
          {/if}
          <button onclick={() => void chooseProjectsFolder()} disabled={projectsFolder?.source === "env"}>Choose…</button>
          {#if projectsFolderMsg}<span class={projectsFolderMsg.ok ? "sp-ok" : "sp-err"}>{projectsFolderMsg.ok ? projectsFolderMsg.text : "Not saved"}</span>{/if}
        </div>
      </div>
    </div>
  </section>

  <PermissionSettings />

  <SandboxSettings />

  <CheckoutSettings />

  <HelpersSettings />

  <CompactSettings />

  <CostAskSettings />

  <CommunityModelsSettings />

  <section class="sp-group" aria-labelledby="gen-web">
    <h2 class="sp-group-title" id="gen-web">Web</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Search the web automatically</span>
          <span class="sp-desc">Searches the web when a chat needs fresh facts; each search costs a little cSats.</span>
        </div>
        <div class="sp-controls">
          <button class="sp-switch" role="switch" aria-checked={webAuto} aria-label="Search the web automatically" onclick={toggleWebAuto}></button>
        </div>
      </div>
    </div>
  </section>

  <CloudFailoverSettings />

  {#if showChatE2E}<ChatE2ESettings />{/if}

  <FrontierKeys />

  <section class="sp-group" aria-labelledby="gen-cli">
    <h2 class="sp-group-title" id="gen-cli">Command line</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Install command-line tool</span>
          <span class="sp-desc">
            {#if cliMsg}<span class={cliMsg.ok ? "" : "sp-err"} role="status">{cliMsg.text}</span>
            {:else if cli?.installed && cli.ours}<code>edgecoder</code> is installed at {cli.path}{cli.onPath ? "." : `; ${cli.dir} is not on your PATH yet.`}
            {:else}Adds <code>edgecoder</code> (run <code>edgecoder code</code> in a project folder) at {cli?.path ?? "~/.local/bin/edgecoder"}, using the Node inside this app.{/if}
          </span>
        </div>
        <div class="sp-controls"><button onclick={() => void installCli()} disabled={cliBusy}>{cliBusy ? "Installing…" : cli?.installed && cli.ours ? "Reinstall" : "Install command-line tool"}</button></div>
      </div>
    </div>
  </section>

  <section class="sp-group" aria-labelledby="gen-network">
    <h2 class="sp-group-title" id="gen-network">Network</h2>
    <div class="sp-card">
      <div class="sp-row stack">
        <div class="sp-text">
          <span class="sp-title">Connected through</span>
          {#if meshStatus === "loading"}
            <span class="sp-desc">Checking…</span>
          {:else if meshStatus}
            <span class="sp-inline mesh-line">
              <code>{meshStatus.url}</code>
              {#if meshStatus.region}<span class="sp-pill" title="Coordinator region">{meshStatus.region}</span>{/if}
              {#if meshStatus.latencyMs !== null}<span class="sp-pill" title="Median /identity round trip">{meshStatus.latencyMs} ms</span>{/if}
              <span class="sp-ok"><span class="sp-dot on"></span> Joined</span>
            </span>
            <span class="sp-desc">
              {#if meshStatus.steered}
                Chosen as the fastest healthy coordinator in EdgeCoder's signed registry; its identity key matched the registry.
              {:else if meshStatus.fallbackReason}
                Using the default coordinator (the coordinator registry was not usable: {meshStatus.fallbackReason.split(":")[0].replaceAll("_", " ")}).
              {/if}
              This computer joined the network when you signed in; its mesh credentials are issued and renewed automatically. {meshStatus.machines} of your machine{meshStatus.machines === 1 ? "" : "s"} and {meshStatus.agents} machines in all are online.
            </span>
          {:else if meshPaused}
            <AgentPausedNotice reason={meshPaused.reason} agentId={meshPaused.agentId} />
          {:else}
            <span class="sp-desc">Not connected yet. While you're signed in and EdgeCoder is open, this computer's agent joins the network on its own; this can take a minute after the app starts.</span>
          {/if}
        </div>
      </div>
      {#each [["coordinator", "Coordinator URL", "Advanced: the coordinator this computer talks to."], ["portal", "Portal URL", "Advanced: where sign-in, wallet and usage live."]] as const as [kind, label, desc]}
        <div class="sp-row stack">
          <div class="sp-text">
            <span class="sp-title">{label}</span>
            <span class="sp-desc">{desc}</span>
          </div>
          <div class="sp-inline">
            {#if kind === "coordinator"}
              <input type="text" class="grow" aria-label={label} bind:value={coordinatorUrl} placeholder={endpointDefaults.coordinator} />
            {:else}
              <input type="text" class="grow" aria-label={label} bind:value={portalUrl} placeholder={endpointDefaults.portal} />
            {/if}
            <button onclick={() => handleTestEndpoint(kind)} disabled={endpointTest[kind] === "testing"}>
              {endpointTest[kind] === "testing" ? "Testing…" : "Test connection"}
            </button>
            {#if endpointTest[kind] === "ok"}<span class="sp-ok">Reachable</span>{/if}
            {#if endpointTest[kind] === "fail"}<span class="sp-err">Unreachable</span>{/if}
          </div>
        </div>
      {/each}
      {#if endpointError || endpointRestartNeeded}
        <div class="sp-row stack">
          {#if endpointError}<p class="sp-err">{endpointError}</p>{/if}
          {#if endpointRestartNeeded}
            <p class="sp-desc" role="status">
              EdgeCoder needs a restart before it can reach a changed host (the app only connects to hosts it allowed at launch).
              <button class="small" onclick={restartForEndpoints}>Restart now</button>
            </p>
          {/if}
        </div>
      {/if}
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Default endpoints</span>
          <span class="sp-desc">Go back to EdgeCoder's coordinator and portal.</span>
        </div>
        <div class="sp-controls"><button onclick={handleResetEndpoints}>Reset to defaults</button></div>
      </div>
    </div>
  </section>

  <section class="sp-group" aria-labelledby="gen-power">
    <h2 class="sp-group-title" id="gen-power">Power</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Max concurrent tasks</span>
          <span class="sp-desc">Jobs this computer runs at once: your own, and other people's once your account is an approved host (by request during early access).</span>
        </div>
        <div class="sp-controls"><input type="number" class="num" aria-label="Max concurrent tasks" bind:value={maxConcurrentTasks} min="1" max="10" /></div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">CPU cap</span>
          <span class="sp-desc">The most CPU network jobs may use.</span>
        </div>
        <div class="sp-controls">
          <input type="range" aria-label="CPU cap" bind:value={cpuCapPercent} min="10" max="100" />
          <span class="slider-value">{cpuCapPercent}%</span>
        </div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Only run tasks when idle</span>
          <span class="sp-desc">Wait until you are away from the keyboard.</span>
        </div>
        <div class="sp-controls">
          <button class="sp-switch" role="switch" aria-checked={idleOnly} aria-label="Only run tasks when idle" onclick={() => (idleOnly = !idleOnly)}></button>
        </div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Bluetooth mesh</span>
          <span class="sp-desc" data-testid="ble-description">
            When this Mac can't reach EdgeCoder over the internet, it can find nearby EdgeCoder devices over Bluetooth and get AI prompts answered by them; nearby devices can find this Mac too. Payment is signed by both devices and settled once one of them is back online.
          </span>
          <span class="sp-desc">
            Plain prompts and answers travel to the nearby device without encryption, so don't send secrets; bots' offline calls (below) are encrypted to the device you allowed. This Mac runs prompts for others only if an operator has set a mesh token (off by default) or the request is encrypted by a device you allowed below, and never runs code from Bluetooth. Early feature: macOS and iOS only. It scans only while offline; advertising uses little power.
            <button class="link-inline" onclick={() => openPortalPage("/bluetooth")}>Learn more ↗</button>
          </span>
          {#if bleNote}<span class="sp-desc" role="status">{bleNote}</span>{/if}
        </div>
        <div class="sp-controls">
          <button class="sp-switch" role="switch" aria-checked={bleEnabled} aria-label="Enable Bluetooth mesh" disabled={bleSaving} onclick={() => setBle(!bleEnabled)}></button>
        </div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Use my nearby devices over Bluetooth when offline</span>
          <span class="sp-desc" data-testid="ble-offline-description">
            When a bit on Network only can't reach the network and this computer can't run the call, one of the devices you allow below runs it over Bluetooth, free, and the bit goes back to the network once it's reachable. Allowing a device saves its key: prompts are encrypted to that key, so only that device can read them, and a device showing a different key is skipped. Prompts go as text (no tools), and an iPhone answers only while it's charging. Devices you allow here can also send this computer their own sealed requests.
          </span>
          {#each bleMismatch as name (name)}
            <span class="sp-desc" role="status">{name} is nearby but shows a different key than when you allowed it, so it's skipped. If you reinstalled EdgeCoder on it, remove it and allow it again.</span>
          {/each}
          {#if bleOffline.devices.length}
            <span class="sp-desc">Allowed:</span>
            {#each bleOffline.devices as d (d.agentId)}
              <span class="sp-desc">{d.name} <code>{d.agentId}</code> <button class="link-inline" disabled={bleOfflineSaving} onclick={() => void saveBleOffline({ ...bleOffline, devices: bleOffline.devices.filter((x) => x.agentId !== d.agentId) })}>Remove</button></span>
            {/each}
          {:else}
            <span class="sp-desc">No device allowed yet, so nothing is sent over Bluetooth.</span>
          {/if}
          {#each blePairIncoming as p (p.pairId)}
            <span class="sp-desc" role="group" aria-label={`Allow ${p.name}?`} data-testid="ble-pair-incoming">Allow {p.name}? Code <strong class="pair-code">{p.code}</strong> <button class="link-inline" disabled={bleOfflineSaving} onclick={() => void confirmBlePairing(p.pairId, true)}>Allow</button> <button class="link-inline" onclick={() => void confirmBlePairing(p.pairId, false)}>Cancel</button></span>
          {/each}
          {#if bleNearby.length}
            <span class="sp-desc">Nearby now:</span>
            {#each bleNearby as d (d.agentId)}
              <span class="sp-desc">{d.name} · {d.model || "no model"} · {d.deviceType} <input type="text" placeholder="Name (e.g. My iPhone)" aria-label={`Name for ${d.name}`} maxlength="60" bind:value={bleNameDraft[d.agentId]} /> {#if d.sealKey}<button class="link-inline" disabled={bleOfflineSaving || blePair?.state === "pairing"} onclick={() => void allowBleDevice(d)}>Allow</button>{:else}(needs a newer EdgeCoder version to be allowed){/if}</span>
              {#if blePair?.agentId === d.agentId}
                {@const step = blePair}
                <span class="sp-desc" role="group" aria-label={`Confirm ${d.name}`} data-testid="ble-pair-confirm">
                  {#if step.state === "pairing"}Getting a code…
                  {:else if step.state === "code"}Code: <strong class="pair-code">{step.code}</strong> — check the other device shows the same code <button class="link-inline" disabled={bleOfflineSaving} onclick={() => void confirmBlePairing(step.pairId, true, (bleNameDraft[d.agentId] ?? "").trim() || undefined)}>Allow</button> <button class="link-inline" onclick={() => void confirmBlePairing(step.pairId, false)}>Cancel</button>
                  {:else if step.state === "nocode"}Update EdgeCoder on {d.name} to allow it: devices must show matching codes. <button class="link-inline" onclick={() => (blePair = null)}>OK</button>
                  {:else}{step.message} <button class="link-inline" onclick={() => (blePair = null)}>OK</button>{/if}
                </span>
              {/if}
            {/each}
          {/if}
          <span class="sp-desc"><button class="link-inline" onclick={() => void refreshBleNearby()}>Look for nearby devices</button></span>
          {#if bleOfflineNote}<span class="sp-desc" role="status">{bleOfflineNote}</span>{/if}
        </div>
        <div class="sp-controls">
          <button class="sp-switch" role="switch" aria-checked={bleOffline.enabled} aria-label="Use my nearby devices over Bluetooth when offline" disabled={bleOfflineSaving} onclick={() => void saveBleOffline({ ...bleOffline, enabled: !bleOffline.enabled })}></button>
        </div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Code from your phone</span>
          <span class="sp-desc" data-testid="code-relay-description">
            Lets the EdgeCoder app on your iPhone, signed in to this same account, see your trusted projects and the sessions you share, and start or drive sessions here. Projects are named by folder only; no path leaves this Mac.
          </span>
          <span class="sp-desc">
            View only shows sessions without driving them. With On, every command that changes something still asks you, and Auto mode can only be turned on here.
          </span>
          {#if codeRelayNote}<span class="sp-desc" role="status">{codeRelayNote}</span>{/if}
        </div>
        <div class="sp-controls">
          <Select
            ariaLabel="Code from your phone"
            value={codeRelay}
            disabled={codeRelaySaving}
            onChange={(v) => void setCodeRelay(v)}
            options={[{ value: "off", label: "Off" }, { value: "view", label: "View only" }, { value: "on", label: "On" }]}
          />
        </div>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Auto and Full access from the web and iPhone</span>
          <span class="sp-desc">Lets them switch your sessions on this Mac to Auto or Full access. Full access also asks them to confirm it's you.</span>
          {#if remoteElevationNote}<span class="sp-desc" role="status">{remoteElevationNote}</span>{/if}
        </div>
        <div class="sp-controls">
          <Select
            ariaLabel="Auto and Full access from the web and iPhone"
            value={remoteElevation ? "on" : "off"}
            disabled={remoteElevationSaving}
            onChange={(v) => void setRemoteElevation(v === "on")}
            options={[{ value: "off", label: "Off" }, { value: "on", label: "On" }]}
          />
        </div>
      </div>
    </div>
    <div class="save-row">
      <button class="primary" onclick={save}>Save Settings</button>
    </div>
  </section>

  <section class="sp-group" aria-labelledby="gen-identity">
    <h2 class="sp-group-title" id="gen-identity">Node identity</h2>
    <div class="sp-card">
      {#if identityError}
        <div class="sp-row"><span class="sp-err">{identityError}</span></div>
      {:else if identity}
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Peer ID</span></div>
          <code class="value">{identity.peerId}</code>
        </div>
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Coordinator</span></div>
          <span class="value">{identity.coordinatorUrl}</span>
        </div>
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Network mode</span></div>
          <span class="sp-pill">{identity.networkMode}</span>
        </div>
        <div class="sp-row">
          <div class="sp-text"><span class="sp-title">Public key</span></div>
          <div class="sp-controls">
            <code class="value">{truncatedKey}&hellip;</code>
            <button class="small" onclick={copyPublicKey}>{copiedKey ? "Copied" : "Copy"}</button>
          </div>
        </div>
      {:else}
        <div class="sp-row"><span class="sp-muted">Loading identity…</span></div>
      {/if}
    </div>
  </section>

  <section class="sp-group" aria-labelledby="gen-about">
    <h2 class="sp-group-title" id="gen-about">About</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text"><span class="sp-title">Local model</span><span class="sp-desc">Ollama: <span class:sp-ok={ollamaStatus === "Running"} class:sp-err={ollamaStatus !== "Running" && ollamaStatus !== "Checking..."}>{ollamaStatus}</span>{#if installedModels.length > 0} · installed: {installedModels.join(", ")}{/if}</span></div>
        <code class="value">{activeModel}</code>
      </div>
      <div class="sp-row">
        <div class="sp-text"><span class="sp-title">App version</span></div>
        <code class="value">{appVersion}</code>
      </div>
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Updates</span>
          <span class="sp-desc">
            {#if updateStatus.state === "checking"}Checking…
            {:else if updateStatus.state === "up-to-date"}<span class="sp-ok">Up to date</span>
            {:else if updateStatus.state === "available" || updateStatus.state === "ready"}<span class="sp-warn">v{updateStatus.update.version} {updateStatus.state === "ready" ? "ready" : "available"}</span>
            {:else if updateStatus.state === "downloading"}Downloading… {updateStatus.progress}%
            {:else if updateStatus.state === "installing"}Installing…
            {:else if updateStatus.state === "error"}<span class="sp-err">{updateStatus.message}</span>
            {:else}EdgeCoder checks for updates on its own.{/if}
          </span>
        </div>
        <div class="sp-controls">
          {#if updateStatus.state === "available" || updateStatus.state === "ready"}
            <button class="primary" onclick={handleInstallUpdate}>Restart to update</button>
          {:else if updateStatus.state !== "checking" && updateStatus.state !== "downloading" && updateStatus.state !== "installing"}
            <button onclick={handleCheckUpdate}>{updateStatus.state === "error" ? "Retry" : "Check for updates"}</button>
          {/if}
        </div>
      </div>
      {#if updatesOn}
        <div class="sp-row">
          <div class="sp-text">
            <span class="sp-title">Restart automatically to finish updates</span>
            <span class="sp-desc">Only when nothing is running: no reply streaming, no approval waiting, no unsaved files, no network job or download. You get a 60-second notice.</span>
          </div>
          <div class="sp-controls">
            <button class="sp-switch" role="switch" aria-checked={restartAuto} aria-label="Restart automatically to finish updates" onclick={toggleAutoRestart}></button>
          </div>
        </div>
      {/if}
      <div class="sp-row">
        <div class="sp-text"><span class="sp-title">Open-source licenses</span></div>
        <div class="sp-controls"><button onclick={() => (showLicenses = true)}>View</button></div>
      </div>
    </div>
  </section>
</div>

{#if showLicenses}<OssLicenses onClose={() => (showLicenses = false)} />{/if}

<style>
  .general .mesh-line { margin: 2px 0; font-size: var(--fs-sm); }
  .general .mesh-line code { overflow-wrap: anywhere; }
  .general input.num { width: 72px; }
  .general input[type="range"] { width: 140px; accent-color: var(--accent); }
  .general .slider-value { width: 40px; text-align: right; font-variant-numeric: tabular-nums; color: var(--text-secondary); font-size: var(--fs-sm); }
  .general .value { color: var(--text-secondary); font-size: var(--fs-xs); max-width: 60%; overflow-wrap: anywhere; text-align: right; }
  .general span.value { font-size: var(--fs-sm); }
  .general .save-row { display: flex; justify-content: flex-end; margin-top: 4px; }
  .general p { margin: 0; }
  .general .pair-code { font-variant-numeric: tabular-nums; letter-spacing: 0.04em; white-space: nowrap; }
  .general .link-inline { background: none; border: none; padding: 0; min-height: 0; color: var(--accent); font-size: inherit; cursor: pointer; text-decoration: underline; }
</style>
