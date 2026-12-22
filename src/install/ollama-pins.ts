// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The one Ollama release EdgeCoder installs: the official GitHub release archive of OLLAMA_VERSION,
 * accepted only when its SHA-256 matches the pin below. Never a script piped into a shell.
 *
 * The same values are written into scripts/{linux,macos}/payload/bin/edgecoder-install-ollama.sh
 * and deploy/install.{sh,ps1}; tests/install/ollama-pins.test.ts fails if any of them drift.
 */
export const OLLAMA_VERSION = "0.40.25";
export const OLLAMA_RELEASE_BASE_URL = "https://github.com/ollama/ollama/releases/download";

export type OllamaTarget = "linux-x64" | "linux-arm64" | "darwin" | "win-x64";

export interface OllamaAsset {
  name: string;
  sha256: string;
}

export const OLLAMA_ASSETS: Readonly<Record<OllamaTarget, OllamaAsset>> = {
  "linux-x64": { name: "ollama-linux-amd64.tar.zst", sha256: "48dae470e2cf4a5d42d36dcf8a9364facef4bd277bf2a7a5e7518a9991d4ef99" },
  "linux-arm64": { name: "ollama-linux-arm64.tar.zst", sha256: "cdc2e8b70f6550fc42979eafc2dc1b8d1d2ed9343f430660696bb0a81027c373" },
  darwin: { name: "ollama-darwin.tgz", sha256: "156f23311c9c6fe4c103f9f8dcbb9333856993d670991ab77205cfe23eadd988" },
  "win-x64": { name: "ollama-windows-amd64.zip", sha256: "200af8fb0c11526e1f35fff6302edd18908e571da77d30a228eeed49a73b0ec1" }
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
