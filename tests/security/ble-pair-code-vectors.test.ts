import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BLE_PAIR_CODE_DOMAIN, BLE_PAIR_COMMIT_DOMAIN, blePairCode, blePairCommit, parseBlePairTask } from "../../src/mesh/ble/ble-pair.js";

// The iOS app checks the same fixture (BLEPairCodeVectorsTests.swift), so a Mac and an iPhone show the same code.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/ble-pair-code-vectors.json", import.meta.url), "utf8")) as {
  domain: string;
  commitDomain: string;
  vectors: Array<{ note: string; requesterKey: string; responderKey: string; na: string; nb: string; commitHex: string; code: string }>;
  tasks: { valid: Array<{ task: string; step: string; pairId: string; name?: string; na?: string }>; invalid: string[] };
};
const b = (s: string) => Buffer.from(s, "base64");

describe("BLE pairing code v2 (ble-pair-code-vectors.json)", () => {
  it("uses the fixture's domains", () => {
    expect(fixture.domain).toBe(BLE_PAIR_CODE_DOMAIN);
    expect(fixture.commitDomain).toBe(BLE_PAIR_COMMIT_DOMAIN);
    expect(fixture.vectors.length).toBeGreaterThan(5);
  });

  for (const v of fixture.vectors) {
    it(`matches: ${v.note}`, () => {
      const [pkA, pkB, na, nb] = [b(v.requesterKey), b(v.responderKey), b(v.na), b(v.nb)];
      expect(blePairCommit(pkB, pkA, nb).toString("hex")).toBe(v.commitHex);
      expect(blePairCode(pkA, pkB, na, nb)).toBe(v.code);
      expect(blePairCode(pkB, pkA, na, nb)).toBe(v.code);
      expect(v.code).toMatch(/^\d{3} \d{3}$/);
      // Another nonce doesn't open the commitment.
      const other = Buffer.from(nb);
      other[0] ^= 1;
      expect(blePairCommit(pkB, pkA, other).toString("hex")).not.toBe(v.commitHex);
    });
  }

  it("parses the pairing steps and nothing else", () => {
    for (const t of fixture.tasks.valid) {
      const p = parseBlePairTask(t.task);
      expect(p).toMatchObject({ step: t.step, pairId: t.pairId, ...(t.name ? { name: t.name } : {}) });
      if (t.na) expect((p as { na: Buffer }).na.toString("base64")).toBe(t.na);
    }
    for (const t of fixture.tasks.invalid) expect(parseBlePairTask(t)).toBeNull();
  });
});
