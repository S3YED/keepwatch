import { HOST, currencyCode, money, orderId, type Conversion } from "./core.ts";

/**
 * Signed sales reports: the shop's server tells the collector about an order,
 * so revenue does not rest on what a browser says. Server only: the secret
 * must never reach a page. No DOM, no storage; Web Crypto, so it runs in
 * Node 20+, Bun, Deno and edge functions.
 *
 * A report is the whole state of one order (paid so much, refunded so much),
 * not an event. Sending it again changes nothing and the newest one wins, but
 * a refund only goes up: a payment webhook that comes twice is signed again,
 * later than the refund, and must not turn it back into revenue.
 */

export const SIGNATURE_HEADER = "keepwatch-signature";
/** How far a report's clock may be off, either way. After this a captured report is worthless. */
export const SIGNATURE_TOLERANCE_SEC = 300;
export const SALE_MAX_BYTES = 1024;
/** Far above a browser claim's limit: the shop vouches for it, and 1,500,000 rupiah is an ordinary order. */
export const MAX_SALE_VALUE = 1_000_000_000;
/** Shorter is a mistake (an empty variable, a password), and is refused on both sides. */
export const MIN_SECRET_LENGTH = 32;
/** Two while a secret is being replaced; more is not a rotation. */
const MAX_SIGNATURES = 4;

export type SignedSale = {
  kind: "sale";
  /** The same hostname the thank-you page reports, so both name the same order. */
  site: string;
  orderHash: string;
  /** What was paid, in the currency's major unit. */
  value: number;
  currency: string;
  /** What has been paid back so far, 0 to `value`. */
  refunded: number;
};

export type SaleInput = {
  site: string;
  /** The id the thank-you page passes to `keepwatch.convert()`. Hashed here, never sent. */
  orderId: string | number;
  value: number;
  currency: string;
  refunded?: number;
};

const encoder = new TextEncoder();
const SHA256_HEX = /^[0-9a-f]{64}$/;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (b) => parseInt(b, 16));

const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);

/** Strict, like `parseConversion`: one bad field refuses the report. */
function parseSale(raw: unknown): SignedSale | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== "sale" || r.orderId !== undefined) return null;
  if (typeof r.site !== "string" || !HOST.test(r.site)) return null;
  if (typeof r.orderHash !== "string" || !SHA256_HEX.test(r.orderHash)) return null;
  if (typeof r.value !== "number" || typeof r.refunded !== "number") return null;
  const value = money(r.value, MAX_SALE_VALUE);
  const refunded = money(r.refunded, MAX_SALE_VALUE);
  const currency = currencyCode(r.currency);
  if (value === null || refunded === null || currency === null || refunded > value) return null;
  return { kind: "sale", site: r.site, orderHash: r.orderHash, value, currency, refunded };
}

/**
 * For the shop's server: the body and headers to POST to the collector.
 * Throws on bad input, so a wrong amount is noticed where it is made.
 */
export async function signSale(input: SaleInput, secret: string, now = Date.now()): Promise<{ body: string; headers: Record<string, string> }> {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) throw new Error(`keepwatch: the secret needs at least ${MIN_SECRET_LENGTH} characters`);
  const id = orderId(input.orderId);
  if (id === null) throw new Error("keepwatch: orderId must be 1 to 64 letters, digits or . _ : # / -");
  const site = input.site.toLowerCase();
  const sale = parseSale({
    kind: "sale",
    site,
    orderHash: hex(await crypto.subtle.digest("SHA-256", encoder.encode(`keepwatch:${site}:${id}`))),
    value: input.value,
    currency: input.currency,
    refunded: input.refunded ?? 0,
  });
  if (!sale) throw new Error(`keepwatch: needs a hostname, a value of 0 to ${MAX_SALE_VALUE}, a 3-letter currency, and no more refunded than paid`);
  const body = JSON.stringify(sale);
  const t = Math.floor(now / 1000);
  const mac = hex(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(`${t}.${body}`)));
  return { body, headers: { "content-type": "application/json", [SIGNATURE_HEADER]: `t=${t},v1=${mac}` } };
}

export type SaleCheck =
  /** `at`: when the report was signed, in unix seconds. Store it: `settleSale` orders reports by it. */
  | { ok: true; sale: SignedSale; at: number }
  | { ok: false; reason: "too-large" | "bad-signature-header" | "expired" | "bad-sale" | "unknown-site" | "wrong-signature" };

function readHeader(header: string | null): { t: number; macs: string[] } | null {
  if (!header || header.length > 512) return null;
  let t: number | null = null;
  const macs: string[] = [];
  for (const part of header.split(",")) {
    const [key, value = ""] = part.trim().split("=", 2);
    if (key === "t") {
      if (t !== null || !/^\d{10}$/.test(value)) return null;
      t = Number(value);
    } else if (key === "v1") {
      if (!SHA256_HEX.test(value)) return null;
      macs.push(value);
    }
  }
  return t !== null && macs.length > 0 && macs.length <= MAX_SIGNATURES ? { t, macs } : null;
}

/**
 * For the collector: is this report from the shop? `body` is the raw request
 * text, before any JSON parsing. `secretsFor` returns the secrets of one site
 * (two while one is being replaced); a report signed with another site's
 * secret is refused. Answer every failure with the same 401: the reason is
 * for the collector's own log.
 */
export async function verifySale(
  body: string,
  header: string | null,
  secretsFor: (site: string) => readonly string[] | undefined | Promise<readonly string[] | undefined>,
  now = Date.now(),
): Promise<SaleCheck> {
  if (encoder.encode(body).length > SALE_MAX_BYTES) return { ok: false, reason: "too-large" };
  const signature = readHeader(header);
  if (!signature) return { ok: false, reason: "bad-signature-header" };
  if (Math.abs(now / 1000 - signature.t) > SIGNATURE_TOLERANCE_SEC) return { ok: false, reason: "expired" };
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, reason: "bad-sale" };
  }
  const sale = parseSale(raw);
  if (!sale) return { ok: false, reason: "bad-sale" };
  // Anyone can name a site we do not know: a lookup that finds nothing must refuse, not throw.
  const found = await secretsFor(sale.site);
  const secrets = (Array.isArray(found) ? found : []).filter((s) => typeof s === "string" && s.length >= MIN_SECRET_LENGTH);
  if (!secrets.length) return { ok: false, reason: "unknown-site" };
  const signed = encoder.encode(`${signature.t}.${body}`);
  for (const secret of secrets) {
    const key = await hmacKey(secret, "verify");
    // subtle.verify compares in constant time.
    for (const mac of signature.macs) if (await crypto.subtle.verify("HMAC", key, unhex(mac), signed)) return { ok: true, sale, at: signature.t };
  }
  return { ok: false, reason: "wrong-signature" };
}

/** One order as a collector stores it, under `conversionKey`. */
export type SaleRow = {
  site: string;
  orderHash?: string;
  /** Who vouches for the money. Only "server" is revenue; "browser" is a claim. */
  source: "browser" | "server";
  value: number;
  currency: string;
  refunded: number;
  /** When the newest signed report was signed, unix seconds. Null without one. */
  signedAt: number | null;
  /** Who watched what: always the browser's word, also on a signed order. */
  viewer?: string;
  video?: string;
  variant?: string;
};

/**
 * Fold a report into the stored row, in whichever order they arrive. The
 * shop decides the money, the browser only adds who watched. So a browser
 * that names a real order with a made-up amount changes nothing once the
 * shop has reported, and is overwritten when the shop reports later.
 * Run read, settle and write in one transaction per key.
 */
export function settleSale(row: SaleRow | null, report: Conversion | { sale: SignedSale; at: number }): SaleRow {
  if ("sale" in report) {
    const { sale, at } = report;
    // Money that went back stays back, whichever report is newer: a repeated "paid" is signed
    // after the refund, and the clocks of two shop servers differ.
    const known = row?.signedAt != null && row.currency === sale.currency ? row.refunded : 0;
    const refunded = Math.max(known, sale.refunded);
    if (row?.signedAt != null && at < row.signedAt)
      return row.currency === sale.currency ? { ...row, refunded: Math.min(refunded, row.value) } : row;
    return {
      ...row,
      site: sale.site,
      orderHash: sale.orderHash,
      source: "server",
      value: sale.value,
      currency: sale.currency,
      refunded: Math.min(refunded, sale.value),
      signedAt: at,
    };
  }
  const watched = {
    viewer: report.viewer,
    ...(report.video && report.variant ? { video: report.video, variant: report.variant } : {}),
  };
  if (row) return row.viewer ? row : { ...row, ...watched };
  return {
    site: report.site,
    ...(report.orderHash ? { orderHash: report.orderHash } : {}),
    source: "browser",
    value: report.value,
    currency: report.currency,
    refunded: 0,
    signedAt: null,
    ...watched,
  };
}

export type SalesTotal = { orders: number; value: number };

/** Per currency: revenue the shop signed for (refunds taken off), and apart from it what only a browser claimed. */
export function salesTotals(rows: readonly SaleRow[]): Record<string, { signed: SalesTotal; claimed: SalesTotal }> {
  const out: Record<string, { signed: SalesTotal; claimed: SalesTotal }> = {};
  for (const r of rows) {
    const c = (out[r.currency] ??= { signed: { orders: 0, value: 0 }, claimed: { orders: 0, value: 0 } });
    const total = r.source === "server" ? c.signed : c.claimed;
    total.orders++;
    total.value = Math.round((total.value + r.value - r.refunded) * 100) / 100;
  }
  return out;
}
