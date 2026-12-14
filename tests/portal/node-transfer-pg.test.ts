// PortalStore.transferNodeEnrollment on a real Postgres (CI's service, or a local one via TEST_DATABASE_URL).
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PortalStore } from "../../src/portal/store.js";

const PG_URL = process.env.TEST_DATABASE_URL;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe.skipIf(!PG_URL)("node transfer on Postgres", () => {
  it("pins the machine key for the owner and token only; moves only the row with that key, replaces the token, writes one audit row; names follow the rules", async () => {
    const schema = `nt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema}` });
    try {
      const store = new PortalStore(pool);
      await store.migrate();
      await store.upsertNodeEnrollment({ nodeId: "desk-1", nodeKind: "agent", ownerUserId: "u-old", ownerEmail: "old@x.io", registrationTokenHash: sha("old-token"), emailVerified: true });
      await store.setNodeApproval("desk-1", true);
      const KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexample\n-----END PUBLIC KEY-----\n";
      // Not pinned yet: nothing can move it.
      const base = { nodeId: "desk-1", fromUserId: "u-old", toUserId: "u-new", toEmail: "new@x.io", toEmailVerified: true, newTokenHash: sha("new-token"), oldOwnerHash: sha("u-old"), movedWithUnpaidEarnings: false };
      expect(await store.transferNodeEnrollment({ ...base, fromMachineKeyPem: KEY, transferId: "t-1" })).toBeNull();
      // Pinned only by the owner with the current token.
      expect(await store.pinNodeMachineKey({ nodeId: "desk-1", ownerUserId: "u-x", registrationTokenHash: sha("old-token"), machineKeyPem: KEY })).toBe(false);
      expect(await store.pinNodeMachineKey({ nodeId: "desk-1", ownerUserId: "u-old", registrationTokenHash: sha("other"), machineKeyPem: KEY })).toBe(false);
      expect(await store.pinNodeMachineKey({ nodeId: "desk-1", ownerUserId: "u-old", registrationTokenHash: sha("old-token"), machineKeyPem: KEY })).toBe(true);
      expect((await store.getNodeEnrollment("desk-1"))?.machineKeyPem).toBe(KEY);
      // Another key or the wrong owner moves nothing and writes no audit row.
      expect(await store.transferNodeEnrollment({ ...base, fromMachineKeyPem: "other", transferId: "t0" })).toBeNull();
      expect(await store.transferNodeEnrollment({ ...base, fromUserId: "u-x", fromMachineKeyPem: KEY, transferId: "t1" })).toBeNull();
      expect(await store.listNodeTransfers("desk-1")).toEqual([]);
      const moved = await store.transferNodeEnrollment({ ...base, fromMachineKeyPem: KEY, transferId: "t2" });
      expect(moved).toMatchObject({ ownerUserId: "u-new", ownerEmail: "new@x.io", registrationTokenHash: sha("new-token"), machineKeyPem: KEY, nodeApproved: true, active: true });
      expect(await store.listNodesByOwner("u-old")).toEqual([]);
      expect((await store.listNodeTransfers("desk-1")).map((t) => [t.transferId, t.oldOwnerHash, t.newOwnerUserId])).toEqual([["t2", sha("u-old"), "u-new"]]);
      // The old owner cannot move it back with the same call.
      expect(await store.transferNodeEnrollment({ ...base, fromMachineKeyPem: KEY, transferId: "t3" })).toBeNull();
      expect(await store.getNodeMachineName("desk-1")).toEqual({ machineName: null, setBy: null });
      await store.setNodeMachineName("desk-1", "Codys-Mac-Studio-2", "computer");
      expect((await store.listNodesByOwner("u-new"))[0]).toMatchObject({ machineName: "Codys-Mac-Studio-2", machineNameSetBy: "computer" });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });

  it("never approves a node on transfer: unapproved stays unapproved, an unverified new account un-approves", async () => {
    const schema = `nt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema}` });
    try {
      const store = new PortalStore(pool);
      await store.migrate();
      const KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexample\n-----END PUBLIC KEY-----\n";
      const enroll = async (nodeId: string, approved: boolean) => {
        await store.upsertNodeEnrollment({ nodeId, nodeKind: "agent", ownerUserId: "u-old", ownerEmail: "old@x.io", registrationTokenHash: sha(`${nodeId}-token`), emailVerified: true });
        await store.setNodeApproval(nodeId, approved);
        expect(await store.pinNodeMachineKey({ nodeId, ownerUserId: "u-old", registrationTokenHash: sha(`${nodeId}-token`), machineKeyPem: KEY })).toBe(true);
      };
      const move = (nodeId: string, toEmailVerified: boolean, transferId: string) =>
        store.transferNodeEnrollment({ nodeId, fromUserId: "u-old", fromMachineKeyPem: KEY, toUserId: "u-new", toEmail: "new@x.io", toEmailVerified, newTokenHash: sha(`${transferId}-new`), oldOwnerHash: sha("u-old"), movedWithUnpaidEarnings: false, transferId });

      // Left unapproved on purpose, moved to a verified account: still unapproved and inactive.
      await enroll("held", false);
      expect(await move("held", true, "t-held")).toMatchObject({ ownerUserId: "u-new", emailVerified: true, nodeApproved: false, active: false });
      expect(await store.getNodeEnrollment("held")).toMatchObject({ nodeApproved: false, active: false });

      // Approved, moved to an unverified account: un-approved and inactive.
      await enroll("to-unverified", true);
      expect(await move("to-unverified", false, "t-unv")).toMatchObject({ ownerUserId: "u-new", emailVerified: false, nodeApproved: false, active: false });

      // Approved, moved to a verified account: stays approved and active.
      await enroll("kept", true);
      expect(await move("kept", true, "t-kept")).toMatchObject({ ownerUserId: "u-new", emailVerified: true, nodeApproved: true, active: true });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
});
