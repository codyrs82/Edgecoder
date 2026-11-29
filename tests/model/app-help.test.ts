import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appHelpBlock, chatAppPrompt, chatClientOf, CHAT_CLIENTS, docsUrlFrom, EDGECODER_DOCS_URL, isAboutEdgeCoderApp } from "../../src/model/app-help.js";
import { buildChatSystemPrompt, buildIdeAgentSystemPrompt, type SystemPromptContext } from "../../src/model/system-prompt.js";
import { groundingSearch, webSystemNote } from "../../src/web-tool/tools.js";

const ctx: SystemPromptContext = { activeModel: "qwen3.5:9b", activeModelParamSize: 9, installedModels: [], swarmModels: [], ollamaHealthy: true, queueDepth: 0, connectedAgents: 0 };

describe("appHelpBlock (Using the EdgeCoder app)", () => {
  it("says where the model picker is, what Auto means, and links the docs, for every client", () => {
    for (const c of CHAT_CLIENTS) {
      const help = appHelpBlock(c);
      expect(help).toMatch(/model picker (under|in) the message box \(shows "Auto"/);
      expect(help).toMatch(/Auto = your machines first \(free\), then the/);
      expect(help).toContain("Web: Auto");
      expect(help).toMatch(/Chat [|/] Code switch/);
      expect(help).toContain("Bits");
      expect(help).toContain("cSats");
      expect(help).toContain("test network");
      expect(help).toContain("Use my nearby devices over Bluetooth when offline");
      expect(help).toContain(`Docs: ${EDGECODER_DOCS_URL}`);
      expect(help).toContain("Questions about EdgeCoder itself: answer from this; if unsure say so and point to the docs; don't invent settings, files or models.");
      // Short for small local models (about 250 tokens).
      expect(help.length).toBeLessThan(1_100);
    }
  });

  it("has each client's own screens", () => {
    expect(appHelpBlock("ios")).toContain("tap the model picker");
    expect(appHelpBlock("ios")).toContain("Tabs: Chat, Bits (your bots), Wallet");
    expect(appHelpBlock("desktop")).toContain("gear at the top right");
    expect(appHelpBlock("desktop")).toContain('"This computer only"');
    expect(appHelpBlock("web")).toContain("on the EdgeCoder website");
    expect(appHelpBlock("web")).toContain("Nodes (your machines)");
  });

  it("never mentions host earnings, payouts or withdrawals in the iOS help (App Store builds)", () => {
    const ios = appHelpBlock("ios").toLowerCase();
    for (const word of ["payout", "withdraw", "earn", "paid to you"]) expect(ios).not.toContain(word);
  });

  it("is the same text as the iOS app's Swift copy (EdgeCoderAppHelp.block)", () => {
    const swift = readFileSync(new URL("../../ios/EdgeCoderIOS/EdgeCoderIOS/Core/PortalChatClient.swift", import.meta.url), "utf8");
    const m = swift.match(/static let block = """\n([\s\S]*?)\n\s*"""/);
    expect(m).not.toBeNull();
    const block = m![1].split("\n").map((l) => l.replace(/^ {8}/, "")).join("\n");
    expect(block).toBe(appHelpBlock("ios"));
  });

  it("chatAppPrompt is a short identity line and the help", () => {
    const p = chatAppPrompt("ios");
    expect(p).toMatch(/^You are EdgeCoder's chat assistant/);
    expect(p.endsWith(appHelpBlock("ios"))).toBe(true);
  });
});

describe("docsUrlFrom", () => {
  it("takes an https DOCS_SITE_URL, else the default docs site", () => {
    expect(docsUrlFrom("https://docs.example.org/")).toBe("https://docs.example.org");
    expect(docsUrlFrom("http://localhost:5173")).toBe("https://docs.edgecoder.io");
    expect(docsUrlFrom(undefined)).toBe("https://docs.edgecoder.io");
  });
});

describe("chatClientOf", () => {
  it("takes the request's client, then the iOS app's user agent, else the web chat", () => {
    expect(chatClientOf("desktop", "Mozilla/5.0")).toBe("desktop");
    expect(chatClientOf("ios", undefined)).toBe("ios");
    expect(chatClientOf(undefined, "EdgeCoder/45 CFNetwork/1568.100.1 Darwin/24.0.0")).toBe("ios");
    expect(chatClientOf("android", "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15")).toBe("web");
    expect(chatClientOf(undefined, undefined)).toBe("web");
  });
});

describe("buildChatSystemPrompt", () => {
  it("adds the client's help only when the client is known", () => {
    expect(buildChatSystemPrompt(ctx)).not.toContain("Using the EdgeCoder app");
    const p = buildChatSystemPrompt({ ...ctx, client: "desktop" });
    expect(p).toContain(appHelpBlock("desktop"));
    expect(p.indexOf("Using the EdgeCoder app")).toBeLessThan(p.indexOf("--- Current State ---"));
    expect(buildIdeAgentSystemPrompt({ ...ctx, client: "desktop" }, "/tmp/p")).toContain(appHelpBlock("desktop"));
  });

  it("describes EdgeCoder in current terms (cSats, not credits)", () => {
    const p = buildChatSystemPrompt(ctx);
    expect(p).toContain("cSats (1 cSat = 1 sat");
    expect(p).not.toMatch(/\bcredits\b/i);
  });
});

describe("isAboutEdgeCoderApp", () => {
  const about = [
    "How do I change my models here in edgecoder?",
    "how do i change my models here in EdgeCoder",
    "What is EdgeCoder?",
    "Where are the settings in Edge Coder?",
    "how do I turn off web search in this app?",
    "where is my cSats balance in the app?",
    "How can I switch the model in here?",
  ];
  const notAbout = [
    "How do I change the model in PyTorch?",
    "What's the latest news on the Fed?",
    "search the web for edgecoder",
    "Summarise https://github.com/someone/edgecoder",
    "How do I reverse a linked list in Python?",
    "Why does `edgecoder.config` fail to load? ```\nimport edgecoder\n```",
    "How do I deploy my app to the App Store?",
    "",
  ];
  it.each(about)("about the app: %s", (m) => expect(isAboutEdgeCoderApp(m)).toBe(true));
  it.each(notAbout)("not about the app: %s", (m) => expect(isAboutEdgeCoderApp(m)).toBe(false));
  it("ignores a long pasted text that happens to name EdgeCoder", () => {
    expect(isAboutEdgeCoderApp(`${"lorem ipsum ".repeat(60)} EdgeCoder`)).toBe(false);
  });
});

describe("Web: Auto skips questions about the EdgeCoder app", () => {
  it("grounding doesn't search an app question, even one with fresh-info words", () => {
    expect(groundingSearch([{ role: "user", content: "How do I change my models here in edgecoder?" }])).toBeNull();
    expect(groundingSearch([{ role: "user", content: "What's the latest version of the EdgeCoder app?" }])).toBeNull();
    // Still searched: the same kind of question about something else, and an explicit ask.
    expect(groundingSearch([{ role: "user", content: "What's the latest version of Node.js?" }])).not.toBeNull();
    expect(groundingSearch([{ role: "user", content: "search the web for edgecoder" }])).not.toBeNull();
  });

  it("the web note tells the model not to search for the app", () => {
    expect(webSystemNote()).toContain("Don't search for questions about the EdgeCoder app itself");
  });
});
