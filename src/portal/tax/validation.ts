// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Host tax information (docs/host-tax-info.md): what a host submits before payouts, checked here
 * before anything is sealed or stored.
 *
 * - US persons give a W-9: legal name, entity type (with the LLC tax classification), address and
 *   an SSN, ITIN or EIN.
 * - Everyone else certifies foreign status: W-8BEN for individuals, W-8BEN-E for entities, with the
 *   country of tax residence, a foreign TIN (or the reason there is none) and an optional treaty
 *   claim (W-8BEN Part II).
 * - Every form ends with an electronic signature: the signer's typed name and a ticked
 *   certification that matches the IRS form's.
 *
 * TINs are checked for shape only (no external TIN matching): SSNs with area 000, 666 or 900-999,
 * group 00 or serial 0000, the SSA's advertising numbers and nine equal digits are refused; ITINs
 * must have a 9 first and an IRS middle range; EINs must start with an IRS campus prefix. The
 * SSA's reserved range 987-65-4320..4329 and EIN prefix 00 are never issued: they are refused
 * unless `allowReservedTestTins` is set, which only tests do (tests never use real tax IDs).
 */

import { z } from "zod";

export const TAX_FORM_TYPES = ["w9", "w8ben", "w8ben_e"] as const;
export type TaxFormType = (typeof TAX_FORM_TYPES)[number];

/** The IRS revision each form follows; stored with every submission. */
export const TAX_FORM_VERSIONS: Record<TaxFormType, string> = {
  w9: "W-9 (Rev. March 2024)",
  w8ben: "W-8BEN (Rev. October 2021)",
  w8ben_e: "W-8BEN-E (Rev. October 2021)"
};

export const TAX_FORM_LABELS: Record<TaxFormType, string> = { w9: "W-9", w8ben: "W-8BEN", w8ben_e: "W-8BEN-E" };

/** W-9 line 3a, with the LLC's tax classification on its own field. */
export const US_ENTITY_TYPES = ["individual", "c_corp", "s_corp", "partnership", "trust_estate", "llc", "other"] as const;
export const US_ENTITY_LABELS: Record<(typeof US_ENTITY_TYPES)[number], string> = {
  individual: "Individual / sole proprietor",
  c_corp: "C corporation",
  s_corp: "S corporation",
  partnership: "Partnership",
  trust_estate: "Trust / estate",
  llc: "LLC",
  other: "Other"
};
/** The LLC's classification (W-9 line 3a: C, S or P; a single-member LLC disregarded for tax files as its owner). */
export const LLC_TAX_CLASSES = ["c", "s", "p", "disregarded"] as const;

/** W-8BEN-E line 4 (chapter 3 status), the common ones. */
export const FOREIGN_ENTITY_TYPES = ["corporation", "partnership", "disregarded", "trust", "other"] as const;

export const TIN_KINDS = ["ssn", "itin", "ein", "foreign", "none"] as const;
export type TinKind = (typeof TIN_KINDS)[number];

// ── Certifications (plain-language versions of the IRS form certifications) ──

export const CERTIFICATIONS: Record<TaxFormType, string[]> = {
  w9: [
    "Under penalties of perjury, I certify that:",
    "1. The taxpayer identification number on this form is my correct taxpayer identification number.",
    "2. I am not subject to backup withholding because I am exempt from it, or the IRS has not notified me that I am subject to backup withholding because I failed to report all interest or dividends, or the IRS has notified me that I am no longer subject to it.",
    "3. I am a U.S. citizen or other U.S. person.",
    "4. Any FATCA exemption code I entered is correct.",
    "The IRS does not require my consent to any provision of this form other than the certifications required to avoid backup withholding."
  ],
  w8ben: [
    "Under penalties of perjury, I declare that I have examined the information on this form and to the best of my knowledge and belief it is true, correct and complete. I further certify that:",
    "1. I am the individual who is the beneficial owner (or am authorized to sign for the individual who is the beneficial owner) of all the income to which this form relates.",
    "2. The person named on this form is not a U.S. person.",
    "3. This form relates to income not effectively connected with the conduct of a trade or business in the United States, or effectively connected income that is not subject to tax under an income tax treaty.",
    "4. The person named on this form is a resident of the treaty country listed (if any) within the meaning of the income tax treaty between the United States and that country.",
    "I authorize this form to be provided to any withholding agent that has control, receipt or custody of the income of which I am the beneficial owner. I agree to submit a new form within 30 days if any certification on this form becomes incorrect."
  ],
  w8ben_e: [
    "Under penalties of perjury, I declare that I have examined the information on this form and to the best of my knowledge and belief it is true, correct and complete. I further certify that:",
    "1. The entity named on this form is the beneficial owner of all the income to which this form relates, and I am authorized to sign for it.",
    "2. The entity named on this form is not a U.S. person.",
    "3. This form relates to income not effectively connected with the conduct of a trade or business in the United States, or effectively connected income that is not subject to tax under an income tax treaty.",
    "I authorize this form to be provided to any withholding agent that has control, receipt or custody of the income of which the entity is the beneficial owner. I agree to submit a new form within 30 days if any certification on this form becomes incorrect."
  ]
};

// ── Countries ──

const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "ZZ", "XA", "XB", "AC", "CP", "DG", "EA", "IC", "TA", "CQ"]);
let countryList: Array<{ code: string; name: string }> | null = null;

/** ISO 3166-1 alpha-2 countries (plus XK) with English names, sorted by name. */
export function countries(): Array<{ code: string; name: string }> {
  if (countryList) return countryList;
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const out: Array<{ code: string; name: string }> = [];
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (NOT_COUNTRIES.has(code)) continue;
      let name: string | undefined;
      try {
        name = names.of(code);
      } catch {
        name = undefined;
      }
      if (name && name !== code && name !== "Unknown Region") out.push({ code, name });
    }
  }
  countryList = out.sort((x, y) => x.name.localeCompare(y.name));
  return countryList;
}

export const isCountryCode = (code: string) => countries().some((c) => c.code === code);

// ── TINs ──

export type TinCheck = { ok: true; digits: string } | { ok: false; reason: string };

const digitsOf = (raw: string) => raw.replace(/[\s-]/g, "");
const RESERVED_TEST_SSN = /^98765432\d$/;
/** Numbers the SSA published in advertising (never valid for anyone). */
const SSA_ADVERTISING = new Set(["078051120", "219099999", "123456789"]);

function reservedTest(digits: string, kind: "ssn" | "itin" | "ein", allow: boolean): boolean | null {
  const reserved = kind === "ein" ? digits.startsWith("00") : RESERVED_TEST_SSN.test(digits);
  if (!reserved) return null;
  return allow;
}

/** An SSN: 9 digits, area not 000/666/9xx, group not 00, serial not 0000. */
export function checkSsn(raw: string, opts: { allowReservedTestTins?: boolean } = {}): TinCheck {
  const d = digitsOf(raw);
  if (!/^\d{9}$/.test(d)) return { ok: false, reason: "An SSN has 9 digits (123-45-6789)." };
  const test = reservedTest(d, "ssn", Boolean(opts.allowReservedTestTins));
  if (test === true) return { ok: true, digits: d };
  if (test === false) return { ok: false, reason: "That number is reserved and is never issued." };
  const area = d.slice(0, 3);
  if (area === "000" || area === "666" || area[0] === "9") return { ok: false, reason: "That is not a valid SSN (it cannot start with 000, 666 or 9). If it starts with 9, it is an ITIN." };
  if (d.slice(3, 5) === "00" || d.slice(5) === "0000") return { ok: false, reason: "That is not a valid SSN." };
  if (SSA_ADVERTISING.has(d) || /^(\d)\1{8}$/.test(d)) return { ok: false, reason: "That is not a valid SSN." };
  return { ok: true, digits: d };
}

/** An ITIN: 9xx-[50-65, 70-88, 90-92, 94-99]-xxxx. */
export function checkItin(raw: string, opts: { allowReservedTestTins?: boolean } = {}): TinCheck {
  const d = digitsOf(raw);
  if (!/^\d{9}$/.test(d)) return { ok: false, reason: "An ITIN has 9 digits (9XX-XX-XXXX)." };
  const test = reservedTest(d, "itin", Boolean(opts.allowReservedTestTins));
  if (test === true) return { ok: true, digits: d };
  if (test === false) return { ok: false, reason: "That number is reserved and is never issued." };
  const mid = Number(d.slice(3, 5));
  const midOk = (mid >= 50 && mid <= 65) || (mid >= 70 && mid <= 88) || (mid >= 90 && mid <= 92) || (mid >= 94 && mid <= 99);
  if (d[0] !== "9" || !midOk) return { ok: false, reason: "That is not a valid ITIN." };
  return { ok: true, digits: d };
}

/** EIN prefixes the IRS assigns (campus codes). */
const EIN_PREFIXES = new Set(
  "01 02 03 04 05 06 10 11 12 13 14 15 16 20 21 22 23 24 25 26 27 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 71 72 73 74 75 76 77 80 81 82 83 84 85 86 87 88 90 91 92 93 94 95 98 99".split(" ")
);

/** An EIN: 9 digits with an IRS-assigned two-digit prefix. */
export function checkEin(raw: string, opts: { allowReservedTestTins?: boolean } = {}): TinCheck {
  const d = digitsOf(raw);
  if (!/^\d{9}$/.test(d)) return { ok: false, reason: "An EIN has 9 digits (12-3456789)." };
  const test = reservedTest(d, "ein", Boolean(opts.allowReservedTestTins));
  if (test === true) return { ok: true, digits: d };
  if (test === false) return { ok: false, reason: "That is not a valid EIN." };
  if (!EIN_PREFIXES.has(d.slice(0, 2)) || /^(\d)\1{8}$/.test(d)) return { ok: false, reason: "That is not a valid EIN." };
  return { ok: true, digits: d };
}

/** A foreign TIN as the residence country writes it: 1-30 letters, digits, spaces, dots, slashes or dashes. */
export function checkForeignTin(raw: string): TinCheck {
  const v = raw.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 ./-]{0,29}$/.test(v) || !/[A-Z0-9]{2,}/.test(v.replace(/[ ./-]/g, ""))) return { ok: false, reason: "Enter the tax ID as your country writes it (letters and digits)." };
  return { ok: true, digits: v };
}

export function formatTin(kind: TinKind, digits: string): string {
  if (kind === "ein") return `${digits.slice(0, 2)}-${digits.slice(2)}`;
  if (kind === "ssn" || kind === "itin") return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
  return digits;
}

export const tinLast4 = (digits: string) => digits.replace(/[^A-Za-z0-9]/g, "").slice(-4);

// ── The submission ──

const text = (max: number) => z.string().trim().max(max);
const required = (max: number, what: string) => z.string().trim().min(1, `${what} is required.`).max(max);

const addressSchema = z.object({
  line1: required(200, "Street address"),
  line2: text(200).optional().default(""),
  city: required(100, "City"),
  /** US: the two-letter state; elsewhere: region or province, optional. */
  region: text(100).optional().default(""),
  postalCode: text(20).optional().default(""),
  country: z.string().trim().toUpperCase().length(2)
});
export type TaxAddress = z.infer<typeof addressSchema>;

const signatureSchema = z.object({
  /** The signer's full name, typed. */
  name: required(200, "Your typed name"),
  /** Entities: the signer's capacity (Owner, Director, ...). */
  capacity: text(100).optional().default(""),
  certify: z.literal(true, { message: "Tick the certification to sign." })
});

export const taxSubmissionSchema = z.object({
  usPerson: z.boolean(),
  formType: z.enum(TAX_FORM_TYPES),
  legalName: required(200, "Legal name"),
  businessName: text(200).optional().default(""),
  /** W-9: US_ENTITY_TYPES. W-8BEN-E: FOREIGN_ENTITY_TYPES. W-8BEN: "individual". */
  entityType: z.string().trim().max(40),
  llcTaxClass: z.enum(LLC_TAX_CLASSES).optional(),
  otherEntityDescription: text(100).optional().default(""),
  address: addressSchema,
  /** Country of tax residence (W-8). US for a W-9. */
  taxCountry: z.string().trim().toUpperCase().length(2),
  /** W-9: ssn | itin | ein. W-8: the optional US TIN kind. */
  tinKind: z.enum(TIN_KINDS).optional(),
  tin: text(40).optional().default(""),
  foreignTin: text(40).optional().default(""),
  /** W-8: ticked when the residence country does not issue TINs or does not require one here. */
  foreignTinNotRequired: z.boolean().optional().default(false),
  /** W-8BEN Part II (optional): the treaty, its article and the rate claimed. */
  treaty: z
    .object({
      country: z.string().trim().toUpperCase().length(2),
      article: required(40, "Treaty article"),
      ratePct: z.number().min(0).max(30),
      incomeType: required(100, "Type of income"),
      explanation: text(500).optional().default("")
    })
    .optional(),
  /** W-8BEN-E line 5: chapter 4 (FATCA) status, as text (for example "Active NFFE"). */
  fatcaStatus: text(100).optional().default(""),
  /** W-9 certification item 2: ticked if the IRS says backup withholding applies (we cannot pay then). */
  subjectToBackupWithholding: z.boolean().optional().default(false),
  /** W-9 line 4: FATCA exemption code, if any. */
  fatcaExemptionCode: text(4).optional().default(""),
  signature: signatureSchema
});
export type TaxSubmissionInput = z.input<typeof taxSubmissionSchema>;

/** The checked submission: what gets sealed (TINs in canonical form) and the plaintext index fields. */
export interface TaxSubmission {
  formType: TaxFormType;
  formVersion: string;
  usPerson: boolean;
  entityType: string;
  taxCountry: string;
  tinKind: TinKind;
  tinLast4: string | null;
  sealed: SealedTaxDetails;
}

/** Everything in the sealed blob. Never logged, never returned to a client. */
export interface SealedTaxDetails {
  legalName: string;
  businessName: string;
  llcTaxClass?: string;
  otherEntityDescription?: string;
  address: TaxAddress;
  /** Canonical TIN (digits, or the foreign TIN as written); empty when none. */
  tin: string;
  tinKind: TinKind;
  foreignTin: string;
  foreignTinNotRequired: boolean;
  usTin?: { kind: TinKind; value: string };
  treaty?: { country: string; article: string; ratePct: number; incomeType: string; explanation: string };
  fatcaStatus?: string;
  fatcaExemptionCode?: string;
  signatureName: string;
  signatureCapacity: string;
  certificationText: string;
}

export type TaxValidation = { ok: true; value: TaxSubmission } | { ok: false; errors: Record<string, string> };

const normName = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Check a submission. Error messages never repeat the TIN. */
export function validateTaxSubmission(input: unknown, opts: { allowReservedTestTins?: boolean } = {}): TaxValidation {
  const parsed = taxSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join(".") || "form";
      if (!errors[key]) errors[key] = issue.message;
    }
    return { ok: false, errors };
  }
  const s = parsed.data;
  const errors: Record<string, string> = {};
  const err = (k: string, m: string) => (errors[k] ??= m);
  if (!isCountryCode(s.address.country)) err("address.country", "Choose a country.");
  if (!isCountryCode(s.taxCountry)) err("taxCountry", "Choose the country where you are resident for tax.");

  let tinKind: TinKind = "none";
  let tin = "";
  let usTin: SealedTaxDetails["usTin"];
  const tinCheck = (kind: TinKind, raw: string): TinCheck =>
    kind === "ssn" ? checkSsn(raw, opts) : kind === "itin" ? checkItin(raw, opts) : kind === "ein" ? checkEin(raw, opts) : { ok: false, reason: "Choose the kind of number." };

  if (s.usPerson) {
    if (s.formType !== "w9") err("formType", "US persons give a W-9.");
    if (!(US_ENTITY_TYPES as readonly string[]).includes(s.entityType)) err("entityType", "Choose your federal tax classification.");
    if (s.entityType === "llc" && !s.llcTaxClass) err("llcTaxClass", "Choose the LLC's tax classification.");
    if (s.entityType === "other" && !s.otherEntityDescription) err("otherEntityDescription", "Describe the classification.");
    if (s.taxCountry !== "US") err("taxCountry", "A W-9 is for US persons: the tax country is US.");
    if (s.address.country !== "US") err("address.country", "A W-9 needs a US address.");
    if (!/^[A-Z]{2}$/i.test(s.address.region)) err("address.region", "Enter the two-letter state.");
    if (!/^\d{5}(-\d{4})?$/.test(s.address.postalCode)) err("address.postalCode", "Enter a ZIP code (12345 or 12345-6789).");
    if (s.subjectToBackupWithholding) {
      err("subjectToBackupWithholding", "EdgeCoder can't pay accounts the IRS has made subject to backup withholding yet. Contact support.");
    }
    const kind = s.tinKind ?? "none";
    if (kind !== "ssn" && kind !== "itin" && kind !== "ein") err("tinKind", "Choose SSN, ITIN or EIN.");
    else {
      // An individual or single-member LLC may use an SSN/ITIN; a corporation or partnership needs an EIN.
      if (["c_corp", "s_corp", "partnership", "trust_estate"].includes(s.entityType) && kind !== "ein") err("tinKind", "This classification needs an EIN.");
      if (s.entityType === "llc" && s.llcTaxClass !== "disregarded" && kind !== "ein") err("tinKind", "An LLC taxed as a corporation or partnership needs an EIN.");
      const c = tinCheck(kind, s.tin);
      if (!c.ok) err("tin", c.reason);
      else {
        tinKind = kind;
        tin = c.digits;
      }
    }
  } else {
    if (s.formType === "w9") err("formType", "A W-9 is for US persons. Choose W-8BEN (individual) or W-8BEN-E (entity).");
    if (s.taxCountry === "US") err("taxCountry", "US tax residents are US persons: give a W-9.");
    if (s.formType === "w8ben" && s.entityType !== "individual") err("entityType", "A W-8BEN is for individuals.");
    if (s.formType === "w8ben_e" && !(FOREIGN_ENTITY_TYPES as readonly string[]).includes(s.entityType)) err("entityType", "Choose the entity's status.");
    if (s.formType === "w8ben_e" && !s.signature.capacity) err("signature.capacity", "Enter your capacity (for example Director).");
    if (s.foreignTin) {
      const c = checkForeignTin(s.foreignTin);
      if (!c.ok) err("foreignTin", c.reason);
      else {
        tinKind = "foreign";
        tin = c.digits;
      }
    } else if (!s.foreignTinNotRequired) err("foreignTin", "Enter your tax ID from your country, or tick that you don't have one.");
    if (s.tin) {
      const kind = s.tinKind ?? "none";
      const c = tinCheck(kind, s.tin);
      if (!c.ok) err("tin", c.reason);
      else usTin = { kind, value: c.digits };
    }
    if (s.treaty) {
      if (s.formType !== "w8ben") err("treaty", "Treaty claims here are for individuals (W-8BEN Part II).");
      if (s.treaty.country !== s.taxCountry) err("treaty.country", "The treaty country is your country of tax residence.");
      if (!usTin && !tin) err("treaty", "A treaty claim needs a US or foreign tax ID.");
    }
  }
  // The typed signature: an individual signs with their legal name.
  if ((s.formType === "w9" && s.entityType === "individual") || s.formType === "w8ben") {
    if (normName(s.signature.name) !== normName(s.legalName)) err("signature.name", "Type your name exactly as the legal name above.");
  }
  if (Object.keys(errors).length) return { ok: false, errors };

  const sealed: SealedTaxDetails = {
    legalName: s.legalName,
    businessName: s.businessName,
    ...(s.llcTaxClass && s.entityType === "llc" ? { llcTaxClass: s.llcTaxClass } : {}),
    ...(s.otherEntityDescription && s.entityType === "other" ? { otherEntityDescription: s.otherEntityDescription } : {}),
    address: { ...s.address, region: s.usPerson ? s.address.region.toUpperCase() : s.address.region },
    tin,
    tinKind,
    foreignTin: s.usPerson ? "" : tin,
    foreignTinNotRequired: s.usPerson ? false : s.foreignTinNotRequired,
    ...(usTin ? { usTin } : {}),
    ...(s.treaty && !s.usPerson ? { treaty: s.treaty } : {}),
    ...(s.fatcaStatus && s.formType === "w8ben_e" ? { fatcaStatus: s.fatcaStatus } : {}),
    ...(s.fatcaExemptionCode && s.usPerson ? { fatcaExemptionCode: s.fatcaExemptionCode } : {}),
    signatureName: s.signature.name,
    signatureCapacity: s.signature.capacity,
    certificationText: CERTIFICATIONS[s.formType].join("\n")
  };
  return {
    ok: true,
    value: {
      formType: s.formType,
      formVersion: TAX_FORM_VERSIONS[s.formType],
      usPerson: s.usPerson,
      entityType: s.entityType,
      taxCountry: s.taxCountry,
      tinKind,
      tinLast4: tin ? tinLast4(tin) : usTin ? tinLast4(usTin.value) : null,
      sealed
    }
  };
}

/**
 * When a W-8 stops being valid: the last day of the third calendar year after the year it was
 * signed (a W-8BEN signed 2026-03-01 is good through 2029-12-31). A W-9 does not expire.
 */
export function formExpiresAtMs(formType: TaxFormType, signedAtMs: number): number | null {
  if (formType === "w9") return null;
  const y = new Date(signedAtMs).getUTCFullYear();
  return Date.UTC(y + 4, 0, 1) - 1;
}
