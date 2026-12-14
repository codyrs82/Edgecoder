// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { runCode } from "../executor/run.js";
import { Language, RunResult, IterationRecord, AgentExecution, SandboxPolicy } from "../common/types.js";
import { policyToDockerOptions, type DockerSandboxOptions } from "../executor/docker-sandbox.js";
import { ModelProvider } from "../model/providers.js";
import { planPrompt, codePrompt, reflectPrompt } from "../model/prompts.js";
import { extractCode } from "../model/extract.js";
import { BLEMeshManager } from "../mesh/ble/ble-mesh-manager.js";

export interface AgentOptions {
  maxIterations?: number;
  sandbox?: "host" | "docker";
  /** #45: "local" only for the user's own code (InteractiveAgent). Defaults to "remote". */
  origin?: "local" | "remote";
  /** Docker limits (memory, CPU, network) and run timeout for generated code; unset keeps the defaults. */
  sandboxPolicy?: SandboxPolicy;
  bleMeshManager?: BLEMeshManager;
}

/** Default time limit for one run of generated code. */
export const DEFAULT_RUN_TIMEOUT_MS = 4_000;

export abstract class AgentBase {
  protected readonly maxIterations: number;
  protected readonly sandbox: "host" | "docker";
  protected readonly origin: "local" | "remote";
  protected readonly bleMeshManager?: BLEMeshManager;
  protected readonly runTimeoutMs: number;
  protected readonly dockerOptions: DockerSandboxOptions | undefined;

  constructor(
    protected readonly provider: ModelProvider,
    options?: AgentOptions
  ) {
    this.maxIterations = options?.maxIterations ?? 3;
    this.sandbox = options?.sandbox ?? "docker";
    this.origin = options?.origin ?? "remote";
    this.bleMeshManager = options?.bleMeshManager;
    const policy = options?.sandboxPolicy;
    const timeoutMs = policy?.timeoutMs;
    this.runTimeoutMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RUN_TIMEOUT_MS;
    this.dockerOptions = policy ? policyToDockerOptions(policy) : undefined;
  }

  protected async planTask(task: string): Promise<string> {
    const res = await this.provider.generate({
      prompt: planPrompt(task)
    });
    return res.text;
  }

  protected async generateCode(task: string, language: Language, plan?: string): Promise<string> {
    const res = await this.provider.generate({
      prompt: codePrompt(task, plan ?? task, language)
    });
    const code = extractCode(res.text, language);
    // Empty code "runs" successfully and prints nothing; report it as the failure it is.
    if (!code.trim()) throw new Error("model returned no code");
    return code;
  }

  protected async reflectOnFailure(
    task: string,
    code: string,
    runResult: RunResult
  ): Promise<string> {
    const res = await this.provider.generate({
      prompt: reflectPrompt(task, code, runResult.stderr, runResult.language)
    });
    return extractCode(res.text, runResult.language);
  }

  protected async execute(code: string, language: Language): Promise<RunResult> {
    return runCode(language, code, this.runTimeoutMs, this.sandbox, this.dockerOptions, this.origin);
  }

  protected async runWithRetry(
    task: string,
    language: Language
  ): Promise<AgentExecution> {
    const history: IterationRecord[] = [];
    let plan = "";
    let generatedCode = "";
    let runResult: RunResult | undefined;

    for (let i = 0; i < this.maxIterations; i++) {
      if (i === 0) {
        plan = await this.planTask(task);
        generatedCode = await this.generateCode(task, language, plan);
      } else {
        generatedCode = await this.reflectOnFailure(task, generatedCode, runResult!);
        plan = `Retry ${i + 1}: fixing previous error`;
      }

      runResult = await this.execute(generatedCode, language);

      history.push({
        iteration: i + 1,
        plan,
        code: generatedCode,
        runResult
      });

      if (runResult.ok) {
        return {
          plan,
          generatedCode,
          runResult,
          iterations: i + 1,
          history,
          escalated: false
        };
      }

      if (runResult.queueForCloud) {
        return {
          plan,
          generatedCode,
          runResult,
          iterations: i + 1,
          history,
          escalated: true,
          escalationReason: runResult.queueReason ?? "outside_subset"
        };
      }
    }

    return {
      plan,
      generatedCode: generatedCode!,
      runResult: runResult!,
      iterations: this.maxIterations,
      history,
      escalated: true,
      escalationReason: "max_iterations_exhausted"
    };
  }
}
