import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxPolicy } from "../../src/common/types.js";

// Capture the `docker run` args a run would use, without Docker: the mocked runInDockerSandbox
// builds them with the real buildDockerArgs from the options it was given.
const docker = vi.hoisted(() => ({ calls: [] as { timeoutMs: number; args: string[] }[] }));

vi.mock("../../src/executor/docker-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/executor/docker-sandbox.js")>();
  return {
    ...actual,
    isDockerAvailable: async () => true,
    ensureSandboxImages: async () => ({ ok: true as const }),
    runInDockerSandbox: vi.fn(async (language: "python" | "javascript", code: string, timeoutMs: number, options?: import("../../src/executor/docker-sandbox.js").DockerSandboxOptions) => {
      docker.calls.push({ timeoutMs, args: actual.buildDockerArgs("img", code, options) });
      return { language, ok: true, stdout: "ok", stderr: "", exitCode: 0, durationMs: 1, queueForCloud: false, executed: true };
    })
  };
});

const { buildDockerArgs, policyToDockerOptions, sandboxCpuPercent, sandboxMemoryMB } = await import("../../src/executor/docker-sandbox.js");
const { sandboxEnv } = await import("../../src/config/shared.js");
const { runCode } = await import("../../src/executor/run.js");
const { SwarmWorkerAgent } = await import("../../src/agent/worker.js");
const { InteractiveAgent } = await import("../../src/agent/interactive.js");
const { EdgeCoderLocalProvider } = await import("../../src/model/providers.js");
const { sandboxPolicyFromConfig } = await import("../../src/swarm/sandbox-enforcement.js");

afterEach(() => {
  docker.calls.length = 0;
});

const policy = (p: Partial<SandboxPolicy>): SandboxPolicy => ({ required: true, allowedModes: ["docker"], ...p });

describe("policyToDockerOptions -> docker run args", () => {
  it("puts the policy's memory and CPU limits on the command line", () => {
    const args = buildDockerArgs("img", "c", policyToDockerOptions(policy({ maxMemoryMB: 1024, maxCpuPercent: 150 })));
    expect(args).toContain("--memory=1024m");
    expect(args).toContain("--memory-swap=1024m");
    expect(args).toContain("--cpus=1.50");
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
  });

  it("keeps the defaults for missing or invalid limits", () => {
    for (const p of [policy({}), policy({ maxMemoryMB: 0, maxCpuPercent: -5 }), policy({ maxMemoryMB: Number.NaN })]) {
      const args = buildDockerArgs("img", "c", policyToDockerOptions(p));
      expect(args).toContain("--memory=256m");
      expect(args).toContain("--cpus=0.50");
      expect(args).toContain("--network=none");
    }
  });

  it("never turns a fractional or too-small limit into Docker's 0 = unlimited", () => {
    for (const p of [policy({ maxMemoryMB: 0.5, maxCpuPercent: 0.3 }), policy({ maxMemoryMB: 2, maxCpuPercent: 0.49 })]) {
      const args = buildDockerArgs("img", "c", policyToDockerOptions(p));
      expect(args).toContain("--memory=256m");
      expect(args).toContain("--memory-swap=256m");
      expect(args).toContain("--cpus=0.50");
      expect(args.some((a) => a === "--memory=0m" || a === "--cpus=0.00")).toBe(false);
    }
  });

  it("buildDockerArgs applies the same floors to options passed directly", () => {
    const args = buildDockerArgs("img", "c", { memoryMB: 0.9, cpuPercent: 0.2 });
    expect(args).toContain("--memory=256m");
    expect(args).toContain("--cpus=0.50");
  });

  it("caps the CPU limit at the host's cores", () => {
    expect(sandboxCpuPercent(1000, 4)).toBe(400);
    expect(sandboxCpuPercent(150, 4)).toBe(150);
    expect(sandboxMemoryMB(6)).toBe(6);
    expect(sandboxMemoryMB(5.9)).toBe(256);
  });
});

describe("SANDBOX_MEMORY_MB / SANDBOX_CPU_PERCENT validation", () => {
  const parse = (key: "SANDBOX_MEMORY_MB" | "SANDBOX_CPU_PERCENT", v: string | undefined) => sandboxEnv[key].safeParse(v);

  it("accepts unset, 0 and whole values Docker takes", () => {
    for (const v of [undefined, "0", "6", "1024"]) expect(parse("SANDBOX_MEMORY_MB", v).success).toBe(true);
    for (const v of [undefined, "0", "1", "150"]) expect(parse("SANDBOX_CPU_PERCENT", v).success).toBe(true);
  });

  it("rejects fractions and memory under Docker's 6 MB minimum at startup", () => {
    for (const v of ["0.5", "2", "5", "-1", "abc"]) expect(parse("SANDBOX_MEMORY_MB", v).success).toBe(false);
    for (const v of ["0.3", "-5", "abc"]) expect(parse("SANDBOX_CPU_PERCENT", v).success).toBe(false);
  });
});

describe("runCode applies the options to the docker run", () => {
  it("remote-origin code never gets the network or a writable filesystem", async () => {
    await runCode("python", "print(1)", 4000, "docker", { networkAccess: true, readOnly: false, memoryMB: 512 }, "remote");
    const { args } = docker.calls[0];
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
    expect(args).toContain("--memory=512m");
  });

  it("local-origin code may get the network when its options ask", async () => {
    await runCode("python", "print(1)", 4000, "docker", { networkAccess: true }, "local");
    expect(docker.calls[0].args).not.toContain("--network=none");
  });

  it("no options keeps the current defaults", async () => {
    await runCode("python", "print(1)", 4000, "docker", undefined, "remote");
    const { args } = docker.calls[0];
    expect(args).toEqual(expect.arrayContaining(["--network=none", "--read-only", "--memory=256m", "--cpus=0.50", "--pids-limit=50"]));
  });
});

describe("agents run generated code under their SandboxPolicy", () => {
  const subtask = { id: "s1", taskId: "t1", kind: "micro_loop", language: "python", input: "print hello", timeoutMs: 4000, snapshotRef: "x", projectMeta: {} } as never;

  it("a swarm worker passes the policy's limits and timeout to docker run, network off", async () => {
    const agent = new SwarmWorkerAgent(new EdgeCoderLocalProvider(), {
      sandboxPolicy: policy({ maxMemoryMB: 768, maxCpuPercent: 200, networkAccess: true, timeoutMs: 9000 })
    });
    await agent.runSubtask(subtask, "agent-1");
    expect(docker.calls.length).toBeGreaterThan(0);
    const { args, timeoutMs } = docker.calls[0];
    expect(timeoutMs).toBe(9000);
    expect(args).toContain("--memory=768m");
    expect(args).toContain("--cpus=2.00");
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
  });

  it("a worker without a policy keeps the defaults", async () => {
    await new SwarmWorkerAgent(new EdgeCoderLocalProvider()).runSubtask(subtask, "agent-1");
    const { args, timeoutMs } = docker.calls[0];
    expect(timeoutMs).toBe(4000);
    expect(args).toContain("--memory=256m");
    expect(args).toContain("--cpus=0.50");
    expect(args).toContain("--network=none");
  });

  it("an interactive (local) agent honours a policy that allows the network", async () => {
    const agent = new InteractiveAgent(new EdgeCoderLocalProvider(), { sandboxPolicy: policy({ networkAccess: true, maxMemoryMB: 300 }) });
    await agent.run("print hello", "python");
    const { args } = docker.calls[0];
    expect(args).not.toContain("--network=none");
    expect(args).toContain("--memory=300m");
  });
});

describe("sandboxPolicyFromConfig", () => {
  it("maps SANDBOX_MEMORY_MB and SANDBOX_CPU_PERCENT, never network", () => {
    expect(sandboxPolicyFromConfig("docker", { SANDBOX_REQUIRED: true, SANDBOX_MEMORY_MB: 512, SANDBOX_CPU_PERCENT: 100 })).toEqual({
      required: true,
      allowedModes: ["docker"],
      maxMemoryMB: 512,
      maxCpuPercent: 100,
      networkAccess: false
    });
  });

  it("leaves limits out when unset or zero, so the defaults apply", () => {
    const p = sandboxPolicyFromConfig("docker", { SANDBOX_MEMORY_MB: 0 });
    expect(p.maxMemoryMB).toBeUndefined();
    expect(p.maxCpuPercent).toBeUndefined();
    const args = buildDockerArgs("img", "c", policyToDockerOptions(p));
    expect(args).toContain("--memory=256m");
    expect(args).toContain("--cpus=0.50");
  });
});
