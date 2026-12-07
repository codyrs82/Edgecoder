// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The one Ollama release EdgeCoder installs: the official GitHub release archive of OLLAMA_VERSION,
 * accepted only when its SHA-256 matches the pin below. Never a script piped into a shell.
 *
 * The same values are written into scripts/{linux,macos}/payload/bin/edgecoder-install-ollama.sh
 * and deploy/install.{sh,ps1}; tests/install/ollama-pins.test.ts fails if any of them drift.
 */
export const OLLAMA_VERSION = "0.40.21";
export const OLLAMA_RELEASE_BASE_URL = "https://github.com/ollama/ollama/releases/download";

export type OllamaTarget = "linux-x64" | "linux-arm64" | "darwin" | "win-x64";

export interface OllamaAsset {
  name: string;
  sha256: string;
}

export const OLLAMA_ASSETS: Readonly<Record<OllamaTarget, OllamaAsset>> = {
  "linux-x64": { name: "ollama-linux-amd64.tar.zst", sha256: "cd138f8e33433ad7d5c227859e7dc04f6333e69fb1ad1729da5d972602064d7b" },
  "linux-arm64": { name: "ollama-linux-arm64.tar.zst", sha256: "3c1ea88ea926ff2996ded5d2062a4fca3cccde198b2b3997603b10d121a8be67" },
  darwin: { name: "ollama-darwin.tgz", sha256: "f6eb3742fafa6ed9bfe337ddcb8047a4fc369bb75f4eb4097761624e19c012ac" },
  "win-x64": { name: "ollama-windows-amd64.zip", sha256: "fa72024c5efea1161a595d09838e045f2a100feb8ab0c01f4d5b3c9d92c64130" }
};

export function ollamaAssetUrl(asset: OllamaAsset, version = OLLAMA_VERSION): string {
  return `${OLLAMA_RELEASE_BASE_URL}/v${version}/${asset.name}`;
}

export function ollamaTargetFor(platform: NodeJS.Platform, arch: string): OllamaTarget | undefined {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return arch === "x64" ? "win-x64" : undefined;
  if (platform === "linux") {
    if (arch === "x64") return "linux-x64";
    if (arch === "arm64") return "linux-arm64";
  }
  return undefined;
}
