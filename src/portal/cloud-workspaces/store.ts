// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Where cloud workspaces are recorded (docs/cloud-workspaces.md, Phase 2): `portal_cloud_workspaces`,
 * one row per workspace machine, created by PortalStore.migrate() (owner-approved) and deleted with
 * the account (USER_DELETE_PLAN). A destroyed workspace's row is kept for its cost and today's caps.
 *
 * Columns: id, user_id, session_key (the synced conversation of the Code session), machine_id (Fly),
 * state (creating | running | suspended | destroyed), secret_sealed (the per-workspace bearer secret,
 * sealed with PORTAL_BOT_SECRETS_KEY), lease_epoch, repo, branch, work_branch, created/last-used/
 * running-since/ended times, running_ms and cost (cost_csats all time; day_csats on day_start_ms).
 */

import type { Pool } from "pg";
import type { WorkspaceState } from "./logic.js";

export const CLOUD_WORKSPACES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS portal_cloud_workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  machine_id TEXT,
  state TEXT NOT NULL,
  secret_sealed TEXT,
  lease_epoch BIGINT NOT NULL DEFAULT 0,
  repo TEXT NOT NULL,
  branch TEXT,
  work_branch TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  last_used_at_ms BIGINT NOT NULL,
  running_since_ms BIGINT,
  running_ms BIGINT NOT NULL DEFAULT 0,
  cost_csats DOUBLE PRECISION NOT NULL DEFAULT 0,
  day_start_ms BIGINT NOT NULL DEFAULT 0,
  day_csats DOUBLE PRECISION NOT NULL DEFAULT 0,
  ended_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS portal_cloud_workspaces_user_idx ON portal_cloud_workspaces (user_id, state);
CREATE INDEX IF NOT EXISTS portal_cloud_workspaces_state_idx ON portal_cloud_workspaces (state, last_used_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS portal_cloud_workspaces_live_session_idx ON portal_cloud_workspaces (user_id, session_key) WHERE state <> 'destroyed';
`;

/** The new table (owner-approved 2026-11-30). */
export async function migrateCloudWorkspaces(pool: Pick<Pool, "query">): Promise<void> {
  await pool.query(CLOUD_WORKSPACES_SCHEMA_SQL);
}

export interface WorkspaceRow {
  id: string;
  userId: string;
  sessionKey: string;
  machineId: string | null;
  state: WorkspaceState;
  secretSealed: string | null;
  leaseEpoch: number;
  repo: string;
  branch: string | null;
  workBranch: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  runningSinceMs: number | null;
  runningMs: number;
  costCSats: number;
  dayStartMs: number;
  dayCSats: number;
  endedAtMs: number | null;
}

export interface WorkspaceStore {
  /** Insert a new row; false when the session already has a live workspace (unique index). */
  insert(row: WorkspaceRow): Promise<boolean>;
  get(id: string): Promise<WorkspaceRow | null>;
  /** The session's live workspace (not destroyed), if any. */
  liveForSession(userId: string, sessionKey: string): Promise<WorkspaceRow | null>;
  /** Live workspaces: the account's, and all of them. */
  countLive(userId?: string): Promise<number>;
  /** Live workspaces, oldest use first (the sweep). */
  listLive(limit: number): Promise<WorkspaceRow[]>;
  /** The account's live workspaces (account deletion). */
  listLiveForUser(userId: string): Promise<WorkspaceRow[]>;
  update(id: string, patch: Partial<Omit<WorkspaceRow, "id" | "userId" | "sessionKey">>): Promise<void>;
  /** Today's spend (day_csats on `dayStartMs`): the session's, and the account's. */
  spentToday(userId: string, dayStartMs: number, sessionKey?: string): Promise<number>;
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

function fromDb(r: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    sessionKey: String(r.session_key),
    machineId: (r.machine_id as string | null) ?? null,
    state: String(r.state) as WorkspaceState,
    secretSealed: (r.secret_sealed as string | null) ?? null,
    leaseEpoch: num(r.lease_epoch),
    repo: String(r.repo),
    branch: (r.branch as string | null) ?? null,
    workBranch: String(r.work_branch),
    createdAtMs: num(r.created_at_ms),
    lastUsedAtMs: num(r.last_used_at_ms),
    runningSinceMs: r.running_since_ms === null || r.running_since_ms === undefined ? null : num(r.running_since_ms),
    runningMs: num(r.running_ms),
    costCSats: num(r.cost_csats),
    dayStartMs: num(r.day_start_ms),
    dayCSats: num(r.day_csats),
    endedAtMs: r.ended_at_ms === null || r.ended_at_ms === undefined ? null : num(r.ended_at_ms),
  };
}

const COLUMNS: Record<keyof Omit<WorkspaceRow, "id" | "userId" | "sessionKey">, string> = {
  machineId: "machine_id",
  state: "state",
  secretSealed: "secret_sealed",
  leaseEpoch: "lease_epoch",
  repo: "repo",
  branch: "branch",
  workBranch: "work_branch",
  createdAtMs: "created_at_ms",
  lastUsedAtMs: "last_used_at_ms",
  runningSinceMs: "running_since_ms",
  runningMs: "running_ms",
  costCSats: "cost_csats",
  dayStartMs: "day_start_ms",
  dayCSats: "day_csats",
  endedAtMs: "ended_at_ms",
};

export class PgWorkspaceStore implements WorkspaceStore {
  constructor(private readonly pool: Pick<Pool, "query">) {}

  async insert(w: WorkspaceRow): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO portal_cloud_workspaces (id, user_id, session_key, machine_id, state, secret_sealed, lease_epoch, repo, branch, work_branch,
         created_at_ms, last_used_at_ms, running_since_ms, running_ms, cost_csats, day_start_ms, day_csats, ended_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT DO NOTHING`,
      [w.id, w.userId, w.sessionKey, w.machineId, w.state, w.secretSealed, w.leaseEpoch, w.repo, w.branch, w.workBranch, w.createdAtMs, w.lastUsedAtMs, w.runningSinceMs, w.runningMs, w.costCSats, w.dayStartMs, w.dayCSats, w.endedAtMs],
    );
    return Number((r as { rowCount?: number | null }).rowCount ?? 0) > 0;
  }

  async get(id: string): Promise<WorkspaceRow | null> {
    const r = await this.pool.query(`SELECT * FROM portal_cloud_workspaces WHERE id = $1`, [id]);
    return r.rows[0] ? fromDb(r.rows[0]) : null;
  }

  async liveForSession(userId: string, sessionKey: string): Promise<WorkspaceRow | null> {
    const r = await this.pool.query(`SELECT * FROM portal_cloud_workspaces WHERE user_id = $1 AND session_key = $2 AND state <> 'destroyed' LIMIT 1`, [userId, sessionKey]);
    return r.rows[0] ? fromDb(r.rows[0]) : null;
  }

  async countLive(userId?: string): Promise<number> {
    const r = userId
      ? await this.pool.query(`SELECT COUNT(*) AS n FROM portal_cloud_workspaces WHERE user_id = $1 AND state <> 'destroyed'`, [userId])
      : await this.pool.query(`SELECT COUNT(*) AS n FROM portal_cloud_workspaces WHERE state <> 'destroyed'`);
    return num(r.rows[0]?.n);
  }

  async listLive(limit: number): Promise<WorkspaceRow[]> {
    const r = await this.pool.query(`SELECT * FROM portal_cloud_workspaces WHERE state <> 'destroyed' ORDER BY last_used_at_ms ASC LIMIT $1`, [limit]);
    return r.rows.map(fromDb);
  }

  async listLiveForUser(userId: string): Promise<WorkspaceRow[]> {
    const r = await this.pool.query(`SELECT * FROM portal_cloud_workspaces WHERE user_id = $1 AND state <> 'destroyed' ORDER BY last_used_at_ms ASC`, [userId]);
    return r.rows.map(fromDb);
  }

  async update(id: string, patch: Partial<Omit<WorkspaceRow, "id" | "userId" | "sessionKey">>): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COLUMNS[k as keyof typeof COLUMNS];
      if (!col || v === undefined) continue;
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    }
    if (!sets.length) return;
    values.push(id);
    await this.pool.query(`UPDATE portal_cloud_workspaces SET ${sets.join(", ")} WHERE id = $${values.length}`, values);
  }

  async spentToday(userId: string, dayStartMs: number, sessionKey?: string): Promise<number> {
    const r = sessionKey
      ? await this.pool.query(`SELECT COALESCE(SUM(day_csats), 0) AS n FROM portal_cloud_workspaces WHERE user_id = $1 AND day_start_ms = $2 AND session_key = $3`, [userId, dayStartMs, sessionKey])
      : await this.pool.query(`SELECT COALESCE(SUM(day_csats), 0) AS n FROM portal_cloud_workspaces WHERE user_id = $1 AND day_start_ms = $2`, [userId, dayStartMs]);
    return num(r.rows[0]?.n);
  }
}

/** In memory (tests, and a portal without a database: workspaces are off there anyway). */
export class MemoryWorkspaceStore implements WorkspaceStore {
  readonly rows = new Map<string, WorkspaceRow>();

  async insert(w: WorkspaceRow): Promise<boolean> {
    if (this.rows.has(w.id)) return false;
    if (w.state !== "destroyed" && [...this.rows.values()].some((x) => x.userId === w.userId && x.sessionKey === w.sessionKey && x.state !== "destroyed")) return false;
    this.rows.set(w.id, { ...w });
    return true;
  }
  async get(id: string) {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  }
  async liveForSession(userId: string, sessionKey: string) {
    const r = [...this.rows.values()].find((x) => x.userId === userId && x.sessionKey === sessionKey && x.state !== "destroyed");
    return r ? { ...r } : null;
  }
  async countLive(userId?: string) {
    return [...this.rows.values()].filter((x) => x.state !== "destroyed" && (!userId || x.userId === userId)).length;
  }
  async listLive(limit: number) {
    return [...this.rows.values()].filter((x) => x.state !== "destroyed").sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs).slice(0, limit).map((x) => ({ ...x }));
  }
  async listLiveForUser(userId: string) {
    return (await this.listLive(Number.MAX_SAFE_INTEGER)).filter((x) => x.userId === userId);
  }
  async update(id: string, patch: Partial<WorkspaceRow>) {
    const r = this.rows.get(id);
    if (!r) return;
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && k !== "id" && k !== "userId" && k !== "sessionKey") (r as unknown as Record<string, unknown>)[k] = v;
  }
  async spentToday(userId: string, dayStartMs: number, sessionKey?: string) {
    return [...this.rows.values()].filter((x) => x.userId === userId && x.dayStartMs === dayStartMs && (!sessionKey || x.sessionKey === sessionKey)).reduce((n, x) => n + x.dayCSats, 0);
  }
}
