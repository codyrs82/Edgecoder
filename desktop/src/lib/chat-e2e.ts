// End-to-end encryption for synced chats (docs/chat-e2e.md): this device's keys and the account's
// chat keys. The portal stores wrapped keys and opaque envelopes; only devices the owner approved
// (or a recovery code) can open them. Off unless the account's chatE2E setting is on.
//
// Trust, in short: a chat key is used only when this device trusts its commitment, which happens
// when (a) this device made it, (b) the owner compared the safety code while approving this
// device and the key matches what was shown, (c) the recovery code opened it, or (d) a key this
// device already trusts endorsed it (a rotation). A wrap from the portal alone is never enough:
// anyone who knows a device's public key (the portal does) can wrap something for it.
import {
  certifyDevice, decryptField, decryptMessage, keysFor, newTurnKey, type TurnKeyWrap, E2EError, encryptField, encryptMessage, endorseKey,
  generateChatKey, generateDeviceKeyPair, generateRecoveryCode, randomBytes, b64u, offProof, safetyCode, unwrapForDevice,
  unwrapWithRecovery, verifyDeviceCert, verifyDeviceKemCert, verifyEndorsement, verifyOffProof, wrapForDevice, wrapForRecovery,
  type ChatKey, type DeviceKeyPair, type DeviceWrap, type DeviceWrapV2, type Envelope,
} from "./chat-e2e-crypto";
import type { SyncMessage } from "./chat-sync";

/** GET /me/chat-e2e?deviceId=… */
export interface E2EStatusView {
  chatE2E: boolean;
  currentKeyId: string | null;
  /** A key holder's "off" for the current key (chat-e2e-crypto.ts offProof). */
  offProof: string | null;
  keys: Array<{ keyId: string; commit: string; endorsedBy: string | null; endorsement: string | null; createdAtMs: number }>;
  devices: Array<{
    deviceId: string; publicKey: string; label: string; status: "pending" | "active" | "revoked"; cert: string | null; certKeyId: string | null; createdAtMs: number;
    /** Post-quantum devices (iPhone on iOS 26+): ML-KEM-768 key and a key holder's certificate. Absent from older portals. */
    kemPublicKey?: string | null; kemCert?: string | null; kemCertKeyId?: string | null;
  }>;
  /** Wraps addressed to the asking device (this app gets v1 only: it publishes no ML-KEM key). */
  wraps: Array<{ keyId: string; wrapped: DeviceWrap | DeviceWrapV2 }>;
  /**
   * Recovery passkeys (set up on an iPhone with iOS 18+, WebAuthn PRF) and the key ids each opens.
   * Shown only: this app can't use a passkey, and takes a key from the phone only through approval.
   * Absent from portals older than this field.
   */
  passkeys?: Array<{ credentialId: string; keyIds: string[]; createdAtMs: number }>;
}

export interface E2EApi {
  status(deviceId: string): Promise<E2EStatusView>;
  registerDevice(d: { deviceId: string; publicKey: string; label: string }): Promise<void>;
  /** A new current key: its wraps for devices, their certificates, and (replacing the old) recovery wraps. */
  putKey(k: {
    keyId: string; commit: string; endorsedBy?: string; endorsement?: string;
    wraps: Array<{ deviceId: string; wrapped: DeviceWrap }>;
    certs: Array<{ deviceId: string; cert: string }>;
    recovery: Array<{ keyId: string; wrapped: Envelope }>;
  }): Promise<void>;
  /** Approve a device: wraps of the keys this device holds, and its certificate under the current key. */
  approve(a: { deviceId: string; wraps: Array<{ keyId: string; wrapped: DeviceWrap }>; cert: string; certKeyId: string }): Promise<void>;
  setEnabled(on: boolean, offProof?: string): Promise<void>;
  recovery(): Promise<Array<{ keyId: string; wrapped: Envelope }>>;
  revokeDevice(deviceId: string): Promise<void>;
  /** Remove passkey recovery for one passkey (its wraps). Set up again only from the iPhone. */
  removePasskey(credentialId: string): Promise<void>;
}

/** What this device keeps (per account): its key pair and the chat keys it trusts. */
export interface E2ELocalState {
  userId: string;
  deviceId: string;
  device: DeviceKeyPair;
  /** kid → commitment of every chat key this device trusts. */
  trusted: Record<string, string>;
  /** While waiting for approval: the key id and commitment the safety code was shown for. */
  expect?: { kid: string; commit: string };
}

export interface E2ELocalStore {
  load(userId: string): Promise<E2ELocalState | undefined>;
  save(s: E2ELocalState): Promise<void>;
}

/** The sync layer's view (chat-cloud.ts). */
export interface ChatSyncCrypto {
  /** Read the account's E2E state again (it changed elsewhere). */
  refresh(): Promise<unknown>;
  /** plain: E2E off. locked: on, but this device can't encrypt yet (wait; never send plaintext). */
  pushMode(): Promise<"plain" | "locked" | { kid: string }>;
  sealMessage(conversationId: string, m: SyncMessage): Promise<SyncMessage>;
  sealField(conversationId: string, field: "title" | "meta", value: unknown): Promise<Envelope>;
  /**
   * `webTurns`: also open web turns (kid w_…, docs/chat-e2e.md "Web turns"). Only a Code session's
   * account copy has them; anywhere else such a message is refused.
   */
  openMessage(conversationId: string, m: SyncMessage, opts?: { webTurns?: boolean }): Promise<SyncMessage>;
  openField(conversationId: string, field: "title" | "meta", env: Envelope): Promise<unknown>;
  /** A one-time key for a cloud turn (docs/chat-e2e.md "Cloud turns"), wrapped under the current key. */
  turnKey?(conversationId: string): Promise<{ turnKid: string; turnKey: string; wrap: TurnKeyWrap }>;
}

export type E2EPhase =
  /** The account has no chat key: E2E was never turned on. */
  | "off"
  /** The account has a key this device doesn't hold yet: approve it from another device, or use the recovery code. */
  | "needs-approval"
  /** This device holds the current key. */
  | "ready";

export class ChatE2E implements ChatSyncCrypto {
  private state: E2ELocalState | null = null;
  private keys = new Map<string, ChatKey>();
  /** Cloud turns' keys, opened once each (keysFor). */
  private turnKeys = new Map<string, ChatKey>();
  private view: E2EStatusView | null = null;
  private unsavedCode: string | null = null;

  constructor(private deps: { api: E2EApi; store: E2ELocalStore; label: () => string; newDeviceKeyPair?: () => Promise<DeviceKeyPair> }) {}

  get status(): E2EStatusView | null { return this.view; }
  get deviceId(): string | null { return this.state?.deviceId ?? null; }
  get userId(): string | null { return this.state?.userId ?? null; }

  /**
   * A recovery code the owner hasn't confirmed saving. Set the moment the portal accepts the key
   * with its recovery wraps (turning on, a rotation), before any later step that could fail, so a
   * failure after that still shows the code. Cleared by recoveryCodeSaved() or signing out.
   */
  get pendingRecoveryCode(): string | null { return this.unsavedCode; }
  /** The owner clicked "I saved it". */
  recoveryCodeSaved(): void { this.unsavedCode = null; }

  get phase(): E2EPhase {
    const v = this.view;
    if (!v?.currentKeyId) return "off";
    return this.keys.has(v.currentKeyId) ? "ready" : "needs-approval";
  }

  /** Signed in as `userId`: this device's keys for that account (made the first time). */
  async load(userId: string): Promise<void> {
    if (this.state?.userId === userId) return;
    this.keys.clear();
    this.view = null;
    this.unsavedCode = null;
    this.state = (await this.deps.store.load(userId)) ?? (await this.newDevice(userId));
  }

  /** Signed out: forget the unlocked keys (the device key stays, wrapped keys stay on the portal). */
  unload(): void {
    this.state = null;
    this.keys.clear();
    this.view = null;
    this.unsavedCode = null;
  }

  private async newDevice(userId: string): Promise<E2ELocalState> {
    const device = await (this.deps.newDeviceKeyPair ?? generateDeviceKeyPair)();
    const s: E2ELocalState = { userId, deviceId: `d_${b64u(randomBytes(12))}`, device, trusted: {} };
    await this.deps.store.save(s);
    return s;
  }

  private need(): E2ELocalState {
    if (!this.state) throw new Error("chat_e2e_not_loaded");
    return this.state;
  }

  /** Read the account's state, register this device, and open every key this device may trust. */
  async refresh(): Promise<E2EStatusView> {
    let s = this.need();
    let v = await this.deps.api.status(s.deviceId);
    let me = v.devices.find((d) => d.deviceId === s.deviceId);
    if (me && (me.status === "revoked" || me.publicKey !== s.device.publicKey)) {
      // Revoked (or the id is taken by another key): start over as a new device.
      this.keys.clear();
      s = this.state = await this.newDevice(s.userId);
      v = await this.deps.api.status(s.deviceId);
      me = undefined;
    }
    // Only an account that uses E2E learns about this device.
    if (!me && v.currentKeyId) {
      await this.deps.api.registerDevice({ deviceId: s.deviceId, publicKey: s.device.publicKey, label: this.deps.label() });
      v = await this.deps.api.status(s.deviceId);
    }
    this.view = v;
    await this.unlock(v);
    return v;
  }

  private async unlock(v: E2EStatusView): Promise<void> {
    const s = this.need();
    const wraps = new Map(v.wraps.map((w) => [w.keyId, w.wrapped]));
    let changed = false;
    const tryOpen = async (kid: string, expected: string) => {
      if (this.keys.has(kid)) return;
      const w = wraps.get(kid);
      if (!w || w.kid !== kid || w.v !== 1) return;
      try {
        const key = await unwrapForDevice(w, s.deviceId, s.device);
        if (key.commit !== expected) return; // not the key this device trusts: ignored
        this.keys.set(kid, key);
        if (s.trusted[kid] !== expected) { s.trusted[kid] = expected; changed = true; }
      } catch { /* a wrap that doesn't open is ignored */ }
    };
    for (const [kid, commit] of Object.entries(s.trusted)) await tryOpen(kid, commit);
    // Waiting for approval: only the exact key the safety code was shown for.
    if (s.expect && !this.keys.has(s.expect.kid)) {
      await tryOpen(s.expect.kid, s.expect.commit);
      if (this.keys.has(s.expect.kid)) { delete s.expect; changed = true; }
    }
    // Rotations: a key endorsed by one this device holds (repeat: a chain of them).
    for (let progress = true; progress;) {
      progress = false;
      for (const k of v.keys) {
        if (this.keys.has(k.keyId) || !k.endorsedBy || !k.endorsement) continue;
        const by = this.keys.get(k.endorsedBy);
        if (!by || !(await verifyEndorsement(by, { kid: k.keyId, commit: k.commit }, k.endorsement))) continue;
        await tryOpen(k.keyId, k.commit);
        if (this.keys.has(k.keyId)) progress = true;
      }
    }
    if (changed) await this.deps.store.save(s);
  }

  // ── turning it on and off ──

  /**
   * Turn E2E on for the account. The first time, this makes the account's chat key and returns the
   * recovery code to show once (it is never stored anywhere readable). On again after an "off": a
   * rotation (a new code). Otherwise (the key already exists, made earlier here or on another
   * device): the setting only, and recoveryCode null. The code is also in pendingRecoveryCode as
   * soon as the portal has its wrap, so a failure in a later step doesn't lose it.
   */
  async enable(): Promise<{ recoveryCode: string | null }> {
    const s = this.need();
    const v = await this.refresh();
    if (v.currentKeyId && !this.keys.has(v.currentKeyId)) throw new Error("chat_e2e_needs_approval");
    let recoveryCode: string | null = null;
    if (v.currentKeyId && !v.chatE2E && v.offProof) {
      // On again after being off: a new key, so the old "off" proof can't be replayed to turn it off.
      recoveryCode = (await this.rotate()).recoveryCode;
    } else if (!v.currentKeyId) {
      const key = await generateChatKey();
      recoveryCode = generateRecoveryCode();
      await this.deps.api.registerDevice({ deviceId: s.deviceId, publicKey: s.device.publicKey, label: this.deps.label() });
      await this.deps.api.putKey({
        keyId: key.kid, commit: key.commit,
        wraps: [{ deviceId: s.deviceId, wrapped: await wrapForDevice(key, s.deviceId, s.device.publicKey) }],
        certs: [{ deviceId: s.deviceId, cert: await certifyDevice(key, s.deviceId, s.device.publicKey) }],
        recovery: [{ keyId: key.kid, wrapped: await wrapForRecovery(key, recoveryCode, s.userId) }],
      });
      this.unsavedCode = recoveryCode;
      s.trusted[key.kid] = key.commit;
      this.keys.set(key.kid, key);
      await this.deps.store.save(s);
    }
    await this.deps.api.setEnabled(true);
    await this.refresh();
    return { recoveryCode };
  }

  /** Turn the setting off: chats are pushed again sealed only at rest (the portal can read them). */
  async disable(): Promise<void> {
    const cur = this.current();
    await this.deps.api.setEnabled(false, cur ? await offProof(cur) : undefined);
    await this.refresh();
  }

  // ── adding a device ──

  /** This device, waiting for approval: the code to compare with the approving device. */
  async mySafetyCode(): Promise<string | null> {
    const s = this.need();
    const v = this.view;
    const cur = v?.keys.find((k) => k.keyId === v.currentKeyId);
    if (!cur || this.keys.has(cur.keyId)) return null;
    if (s.expect?.kid !== cur.keyId || s.expect.commit !== cur.commit) {
      s.expect = { kid: cur.keyId, commit: cur.commit };
      await this.deps.store.save(s);
    }
    return safetyCode(s.device.publicKey, cur.keyId, cur.commit);
  }

  /** Devices waiting for approval, each with the code it should be showing. */
  async pendingDevices(): Promise<Array<{ deviceId: string; label: string; createdAtMs: number; code: string }>> {
    const cur = this.current();
    if (!cur || !this.view) return [];
    const out = [];
    for (const d of this.view.devices) {
      if (d.status !== "pending") continue;
      out.push({ deviceId: d.deviceId, label: d.label, createdAtMs: d.createdAtMs, code: await safetyCode(d.publicKey, cur.kid, cur.commit) });
    }
    return out;
  }

  /** Approve a waiting device (only after the owner saw the same code on both): it gets every key this device holds. */
  async approve(deviceId: string): Promise<void> {
    const cur = this.current();
    const d = this.view?.devices.find((x) => x.deviceId === deviceId && x.status === "pending");
    if (!cur || !d) throw new Error("chat_e2e_cannot_approve");
    const wraps = [];
    for (const key of this.keys.values()) wraps.push({ keyId: key.kid, wrapped: await wrapForDevice(key, d.deviceId, d.publicKey) });
    await this.deps.api.approve({ deviceId, wraps, cert: await certifyDevice(cur, d.deviceId, d.publicKey), certKeyId: cur.kid });
    await this.refresh();
  }

  /** This device, with the printed recovery code instead of another device: opens every key and approves itself. */
  async recover(code: string): Promise<void> {
    const s = this.need();
    const recovered: ChatKey[] = [];
    for (const r of await this.deps.api.recovery()) {
      try { recovered.push(await unwrapWithRecovery(r.wrapped, code, s.userId)); } catch (err) {
        if (err instanceof E2EError && err.reason === "bad_recovery_code") throw err;
      }
    }
    if (!recovered.length) throw new E2EError("bad_recovery_code");
    for (const k of recovered) { this.keys.set(k.kid, k); s.trusted[k.kid] = k.commit; }
    delete s.expect;
    await this.deps.store.save(s);
    await this.refresh();
    const cur = this.current();
    if (!cur) throw new E2EError("unknown_key");
    await this.deps.api.registerDevice({ deviceId: s.deviceId, publicKey: s.device.publicKey, label: this.deps.label() }).catch(() => {});
    const wraps = [];
    for (const key of this.keys.values()) wraps.push({ keyId: key.kid, wrapped: await wrapForDevice(key, s.deviceId, s.device.publicKey) });
    await this.deps.api.approve({ deviceId: s.deviceId, wraps, cert: await certifyDevice(cur, s.deviceId, s.device.publicKey), certKeyId: cur.kid });
    await this.refresh();
  }

  // ── lost devices and rotation ──

  /**
   * A new current key (after a lost device, or "Make a new recovery code" with no device removed):
   * endorsed by the current one, wrapped only for active devices with a valid certificate, and a
   * new recovery code covering every key this device holds (the portal deletes the old recovery
   * wraps, so the old code stops working). Also in pendingRecoveryCode. Old messages stay under
   * their old keys (the lost device had them already).
   */
  async rotate(opts: { revoke?: string } = {}): Promise<{ recoveryCode: string }> {
    const s = this.need();
    const cur = this.current();
    if (!cur || !this.view) throw new Error("chat_e2e_not_ready");
    if (opts.revoke) {
      if (opts.revoke === s.deviceId) throw new Error("chat_e2e_cannot_revoke_self");
      await this.deps.api.revokeDevice(opts.revoke);
      await this.refresh();
    }
    const next = await generateChatKey();
    const wraps = [];
    const certs = [];
    for (const d of this.view.devices) {
      if (d.status !== "active" || d.deviceId === opts.revoke) continue;
      const by = d.certKeyId ? this.keys.get(d.certKeyId) : undefined;
      if (d.deviceId !== s.deviceId && !(by && d.cert && (await verifyDeviceCert(by, d.deviceId, d.publicKey, d.cert)))) continue;
      wraps.push({ deviceId: d.deviceId, wrapped: await wrapForDevice(next, d.deviceId, d.publicKey) });
      certs.push({ deviceId: d.deviceId, cert: await certifyDevice(next, d.deviceId, d.publicKey) });
    }
    if (!wraps.some((w) => w.deviceId === s.deviceId)) {
      wraps.push({ deviceId: s.deviceId, wrapped: await wrapForDevice(next, s.deviceId, s.device.publicKey) });
      certs.push({ deviceId: s.deviceId, cert: await certifyDevice(next, s.deviceId, s.device.publicKey) });
    }
    const recoveryCode = generateRecoveryCode();
    const recovery = [];
    for (const k of [...this.keys.values(), next]) recovery.push({ keyId: k.kid, wrapped: await wrapForRecovery(k, recoveryCode, s.userId) });
    await this.deps.api.putKey({ keyId: next.kid, commit: next.commit, endorsedBy: cur.kid, endorsement: await endorseKey(cur, next), wraps, certs, recovery });
    // The portal replaced the recovery wraps: only this code opens them now. Shown even if a later step fails.
    this.unsavedCode = recoveryCode;
    this.keys.set(next.kid, next);
    s.trusted[next.kid] = next.commit;
    await this.deps.store.save(s);
    await this.refresh();
    return { recoveryCode };
  }

  /** Remove a recovery passkey (e.g. one a lost device could use): its wraps are deleted on the portal. */
  async removePasskey(credentialId: string): Promise<void> {
    await this.deps.api.removePasskey(credentialId);
    await this.refresh();
  }

  /**
   * Whether a device gets post-quantum (v2) wraps: it published an ML-KEM-768 key whose certificate
   * verifies under a key this device holds. Shown in the device list ("Classic encryption" otherwise).
   * This app itself is always classic: it has no ML-KEM, so its own wraps (and the ones it makes for
   * other devices when it approves or rotates) are v1; an iPhone re-wraps its own to v2 on its next refresh.
   */
  async isPostQuantum(deviceId: string): Promise<boolean> {
    const d = this.view?.devices.find((x) => x.deviceId === deviceId);
    const by = d?.kemCertKeyId ? this.keys.get(d.kemCertKeyId) : undefined;
    if (!d?.kemPublicKey || !d.kemCert || !by) return false;
    return verifyDeviceKemCert(by, d.deviceId, d.publicKey, d.kemPublicKey, d.kemCert);
  }

  private current(): ChatKey | undefined {
    const kid = this.view?.currentKeyId;
    return kid ? this.keys.get(kid) : undefined;
  }

  // ── ChatSyncCrypto ──

  async pushMode(): Promise<"plain" | "locked" | { kid: string }> {
    if (!this.state) return "locked";
    const v = this.view ?? (await this.refresh());
    const cur = this.current();
    if (!v.chatE2E) {
      // Off: believed only with a key holder's proof. The portal alone can't make a device that
      // holds the key send plaintext again; without the proof it keeps encrypting.
      if (cur && !(v.offProof && (await verifyOffProof(cur, v.offProof)))) return { kid: cur.kid };
      return "plain";
    }
    return cur ? { kid: cur.kid } : "locked";
  }

  async sealMessage(conversationId: string, m: SyncMessage): Promise<SyncMessage> {
    const cur = this.current();
    if (!cur) throw new Error("chat_e2e_locked");
    const e2e = await encryptMessage(cur, conversationId, { messageId: m.messageId, role: m.role, updatedAtMs: m.updatedAtMs, content: m.content, extra: m.extra ?? null });
    return { messageId: m.messageId, role: m.role, content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.updatedAtMs, ...(m.inProgress ? { inProgress: true } : {}), e2e };
  }

  async sealField(conversationId: string, field: "title" | "meta", value: unknown): Promise<Envelope> {
    const cur = this.current();
    if (!cur) throw new Error("chat_e2e_locked");
    return encryptField(cur, conversationId, field, value);
  }

  async openMessage(conversationId: string, m: SyncMessage, opts?: { webTurns?: boolean }): Promise<SyncMessage> {
    if (!m.e2e) return m;
    // A cloud turn's reply: sealed under its turn key, wrapped under a chat key (keysFor).
    // A web turn: its key wrapped to this device's key (docs/chat-e2e.md "Web turns"); Code sessions only.
    const self = opts?.webTurns && this.state ? { deviceId: this.state.deviceId, device: this.state.device } : null;
    const keys = await keysFor((kid) => this.keys.get(kid), conversationId, m.e2e, this.turnKeys, m.role, self);
    const r = await decryptMessage(keys, conversationId, m, m.e2e);
    const out: SyncMessage = { messageId: m.messageId, role: m.role, content: r.content, createdAtMs: m.createdAtMs, updatedAtMs: r.updatedAtMs };
    if (m.inProgress) out.inProgress = true;
    if (r.extra) out.extra = r.extra;
    return out;
  }

  openField(conversationId: string, field: "title" | "meta", env: Envelope): Promise<unknown> {
    return decryptField((kid) => this.keys.get(kid), conversationId, field, env);
  }

  /** For a cloud turn of an end-to-end encrypted session: a one-time key wrapped under the current key. */
  async turnKey(conversationId: string): Promise<{ turnKid: string; turnKey: string; wrap: TurnKeyWrap }> {
    const cur = this.current();
    if (!cur) throw new Error("chat_e2e_locked");
    return newTurnKey(cur, conversationId);
  }

  /** For tests and the settings page: a key this device holds. */
  hasKey(kid: string): boolean { return this.keys.has(kid); }
}
