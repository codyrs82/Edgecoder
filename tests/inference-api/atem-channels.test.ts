import { describe, expect, it } from "vitest";
import { AtemChannelFilter, atemVisibleText, HEADER_MAX } from "../../src/inference-api/atem-channels.js";

/*
 * What mlx_lm.server 0.32.x leaves in `content` for Muse Glimmer (no response format for it yet):
 * channel headers, the reasoning message and tool-message headers around the calls it extracted.
 * The filter keeps only what the user is meant to see, however the text is split into pieces.
 */

const REASON_ANSWER = " to=self<|message|>The user wants a greeting.<|eom|><|start|>assistant to=user<|message|>Hello! How can I help?";
const TOOL_TURN = " to=self<|message|>Read the file first.<|eom|><|start|>assistant to=commentary<|message|>Let me look.<|eom|><|start|>assistant to=read_file<|message|><|eom|><|start|>assistant to=grep<|message|>";

function viaPieces(text: string, cuts: number[]): string {
  const f = new AtemChannelFilter();
  let out = "";
  let at = 0;
  for (const c of [...cuts, text.length]) {
    out += f.push(text.slice(at, c));
    at = c;
  }
  return out + f.end();
}

describe("AtemChannelFilter", () => {
  it("drops the reasoning message and the headers, keeps the answer", () => {
    expect(atemVisibleText(REASON_ANSWER)).toBe("Hello! How can I help?");
  });

  it("keeps a commentary preamble, drops tool-message headers (the calls come as tool_calls)", () => {
    expect(atemVisibleText(TOOL_TURN)).toBe("Let me look.");
  });

  it("gives the same text whatever the piece boundaries (every split, and token-sized pieces)", () => {
    for (const text of [REASON_ANSWER, TOOL_TURN]) {
      const want = atemVisibleText(text);
      for (let i = 0; i <= text.length; i++) expect(viaPieces(text, [i]), `split at ${i}`).toBe(want);
      const threes = Array.from({ length: Math.floor(text.length / 3) }, (_, k) => (k + 1) * 3);
      expect(viaPieces(text, threes)).toBe(want);
    }
  });

  it("streams the answer as it comes, holding back only a possible marker", () => {
    const f = new AtemChannelFilter();
    expect(f.push(" to=self<|message|>think")).toBe("");
    expect(f.push("ing<|eom|><|start|>assistant to=user<|message|>Hel")).toBe("Hel");
    expect(f.push("lo <|")).toBe("lo ");
    expect(f.push("not a marker")).toBe("<|not a marker");
    expect(f.end()).toBe("");
  });

  it("an answer ended by <|eot|> or a following message stops there", () => {
    expect(atemVisibleText(" to=user<|message|>Done.<|eot|>")).toBe("Done.");
    expect(atemVisibleText("<|start|>assistant to=user<|message|>A<|eom|><|start|>assistant to=self<|message|>B")).toBe("A");
  });

  it("text without headers (a server that splits channels itself) passes through untouched", () => {
    expect(atemVisibleText("Hello there")).toBe("Hello there");
    expect(atemVisibleText("t")).toBe("t");
    expect(viaPieces("tomorrow is fine", [1, 2, 3])).toBe("tomorrow is fine");
    expect(atemVisibleText("")).toBe("");
  });

  it("a header that never closes is not one: the text comes back", () => {
    const long = "to=" + "x".repeat(HEADER_MAX + 10);
    expect(atemVisibleText(long)).toBe(long);
  });

  it("a reply cut off inside the reasoning or a header shows nothing", () => {
    expect(atemVisibleText(" to=self<|message|>Let me thi")).toBe("");
    expect(atemVisibleText(" to=self<|message|>x<|eom|><|start|>assist")).toBe("");
  });
});
