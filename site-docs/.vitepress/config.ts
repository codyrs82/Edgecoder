import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const repoUrl = "https://github.com/codyrs82/Edgecoder";
// #34: GitHub Pages serves this project site under /Edgecoder/; a custom domain serves it at /.
// The Pages workflow sets DOCS_BASE; local builds and a custom domain use "/".
const base = process.env.DOCS_BASE ?? "/";

export default withMermaid(defineConfig({
  title: "EdgeCoder Docs",
  description: "EdgeCoder documentation: run AI coding models on your own machines, use the network when you need more compute, and pay for it in sats over Lightning.",
  base,
  cleanUrls: true,
  // Safari's Smart App Banner for EdgeCoder on iPhone and iPad (src/common/app-store.ts).
  head: [["meta", { name: "apple-itunes-app", content: "app-id=6759273340" }]],
  // sitemap.xml for search engines (the custom domain serves the site at /).
  sitemap: { hostname: process.env.DOCS_SITEMAP_HOSTNAME ?? "https://docs.edgecoder.io/" },
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/how-edgecoder-works" },
      { text: "Architecture", link: "/guide/architecture-deep-dive" },
      { text: "Flows", link: "/guide/request-lifecycle-sequences" },
      { text: "Operations", link: "/operations/public-mesh-operations" },
      { text: "Reference", link: "/reference/api-endpoints-detailed" },
      { text: "GitHub", link: repoUrl }
    ],
    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "Welcome", link: "/" },
          { text: "Getting Started", link: "/guide/getting-started" },
          { text: "Install the Desktop App", link: "/guide/install-desktop" },
          { text: "iOS App", link: "/guide/ios-app" },
          { text: "Run on a Cloud GPU or Linux Server", link: "/guide/cloud-gpu-server" },
          { text: "Buy cSats (pay for network compute)", link: "/guide/buy-csats" },
          { text: "Plans and Pricing", link: "/guide/plans" },
          { text: "Web Chat and Privacy", link: "/guide/web-chat" },
          { text: "Bits, Cloud Bits and Web Search", link: "/guide/bots" },
          { text: "Code in the Cloud", link: "/guide/cloud-code" },
          { text: "Terminal: edgecoder code", link: "/guide/terminal" },
          { text: "Using Network Compute and Reservations", link: "/guide/using-compute" },
          { text: "Hosting", link: "/guide/hosting" },
          { text: "Your Account", link: "/guide/account" },
          { text: "System Overview and Benefits", link: "/guide/system-overview-benefits" },
          { text: "How EdgeCoder Works", link: "/guide/how-edgecoder-works" },
          { text: "IDE Integration (Cursor, Zed, JetBrains, Continue)", link: "/guide/ide-integration" },
          { text: "Architecture Deep Dive", link: "/guide/architecture-deep-dive" },
          { text: "Request Lifecycle Sequences", link: "/guide/request-lifecycle-sequences" },
          { text: "Model Provider Abstraction", link: "/guide/model-provider-abstraction" },
          { text: "Executor Sandbox and Isolation", link: "/guide/executor-sandbox-isolation" },
          { text: "BLE Local Mesh", link: "/guide/ble-local-mesh" },
          { text: "Model Management", link: "/guide/model-management" },
          { text: "Curated and Community Models", link: "/guide/community-models" },
          { text: "Changing Models from the Portal", link: "/guide/remote-model-control" }
        ]
      },
      {
        text: "Operations",
        items: [
          { text: "Public Mesh Operations", link: "/operations/public-mesh-operations" },
          { text: "Deployment Topology", link: "/operations/deployment-topology" },
          { text: "Self-hosting: Hostnames", link: "/operations/self-hosting" },
          { text: "Role-based Runbooks", link: "/operations/role-based-runbooks" },
          { text: "Agent Mesh Peer-Direct Flow", link: "/operations/agent-mesh-peer-direct" },
          { text: "Coordinator Discovery and Failover", link: "/operations/coordinator-discovery-failover" },
          { text: "Executor Subset Reference", link: "/operations/executor-subset-reference" },
          { text: "iOS Power & Background", link: "/operations/ios-power-scheduling" },
          { text: "Stats Ledger Rollout", link: "/operations/stats-ledger-rollout" },
          { text: "Coordinator Federation", link: "/operations/coordinator-federation" },
          { text: "Load Testing", link: "/operations/load-testing" }
        ]
      },
      {
        text: "Security",
        items: [
          { text: "Trust and Security", link: "/security/trust-and-security" },
          { text: "Threat Model", link: "/security/threat-model" },
          { text: "Coordinator Signing Identity", link: "/reference/coordinator-signing-identity" }
        ]
      },
      {
        text: "Economy",
        items: [
          { text: "Credits, Pricing, Issuance", link: "/economy/credits-pricing-issuance" },
          { text: "Settlement Lifecycle", link: "/economy/settlement-lifecycle" },
          { text: "Bitcoin Anchoring", link: "/economy/bitcoin-anchoring" },
          { text: "Issuance Parameters", link: "/reference/issuance-economy-params" }
        ]
      },
      {
        text: "Reference",
        items: [
          { text: "API Surfaces", link: "/reference/api-surfaces" },
          { text: "API Endpoints Detailed", link: "/reference/api-endpoints-detailed" },
          { text: "Runtime Modes", link: "/reference/runtime-modes" },
          { text: "Environment Variables", link: "/reference/environment-variables" },
          { text: "Source Markdown Index", link: "/reference/source-markdown-index" }
        ]
      }
    ],
    socialLinks: [{ icon: "github", link: repoUrl }],
    search: {
      provider: "local"
    }
  },
  mermaid: {},
  mermaidPlugin: {
    class: "mermaid-edgecoder"
  }
}));
