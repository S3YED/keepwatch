import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { conversionKey, parseConversion, type Conversion } from "./core.ts";
import { SIGNATURE_HEADER, salesTotals, settleSale, signSale, verifySale, type SaleRow } from "./sales.ts";

const SECRET = "test-secret-for-shop-a-0123456789abcdef";
const OTHER = "test-secret-for-shop-b-0123456789abcdef";
const NOW = 1_800_000_000_000;
const T = NOW / 1000;
const secrets = (site: string) => (site === "shop.test" ? [SECRET] : site === "other.test" ? [OTHER] : []);
const order = { site: "shop.test", orderId: "order-1042", value: 497, currency: "EUR" };
const hashOf = (site: string, id: string) => createHash("sha256").update(`keepwatch:${site}:${id}`).digest("hex");
/** A shop without our code: plain HMAC over the text it sends. */
const byHand = (body: string, secret = SECRET, t: number | string = T) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const sale = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ kind: "sale", site: "shop.test", orderHash: hashOf("shop.test", "order-1042"), value: 497, currency: "EUR", refunded: 0, ...over });
const reason = async (body: string, header: string | null, now = NOW) => {
  const r = await verifySale(body, header, secrets, now);
  return r.ok ? "accepted" : r.reason;
};
const claim = (over: Partial<Conversion> = {}): Conversion => ({
  kind: "conversion", cid: "c".repeat(32), site: "shop.test", viewer: "v".repeat(32), returning: false,
  video: "offer", variant: "a", value: 497, currency: "EUR", orderHash: hashOf("shop.test", "order-1042"), ...over,
});
const signed = async (over: { value?: number; refunded?: number; currency?: string } = {}, at = NOW) => {
  const { body, headers } = await signSale({ ...order, ...over }, SECRET, at);
  const check = await verifySale(body, headers[SIGNATURE_HEADER]!, secrets, at);
  if (!check.ok) throw new Error(check.reason);
  return check;
};

test("a signed report is accepted, and never carries the order id", async () => {
  const { body, headers } = await signSale(order, SECRET, NOW);
  expect(body).not.toContain("1042");
  expect(await verifySale(body, headers[SIGNATURE_HEADER]!, secrets, NOW)).toEqual({ ok: true, sale: JSON.parse(sale()), at: T });
  // The documented format, checked against another HMAC implementation.
  expect(headers[SIGNATURE_HEADER]).toBe(byHand(body));
  expect(await reason(sale(), byHand(sale()))).toBe("accepted");
});

test("without the site's secret nothing gets in", async () => {
  expect(await reason(sale(), null)).toBe("bad-signature-header");
  expect(await reason(sale(), "")).toBe("bad-signature-header");
  expect(await reason(sale(), byHand(sale(), "guess"))).toBe("wrong-signature");
  // Another customer's valid secret does not sign for this shop.
  expect(await reason(sale(), byHand(sale(), OTHER))).toBe("wrong-signature");
  expect(await reason(sale({ site: "nobody.test" }), byHand(sale({ site: "nobody.test" })))).toBe("unknown-site");
  // A lookup that finds nothing refuses the report; it does not crash the collector.
  expect(await verifySale(sale(), byHand(sale()), () => undefined, NOW)).toEqual({ ok: false, reason: "unknown-site" });
  // An empty or short secret in the collector's config is no secret.
  for (const weak of ["", "short"]) {
    const r = await verifySale(sale(), byHand(sale(), weak), () => [weak], NOW);
    expect(r).toEqual({ ok: false, reason: "unknown-site" });
  }
});

test("a changed body, amount or time breaks the signature", async () => {
  const header = byHand(sale());
  expect(await reason(sale({ value: 4970 }), header)).toBe("wrong-signature");
  expect(await reason(sale({ refunded: 100 }), header)).toBe("wrong-signature");
  expect(await reason(`${sale()} `, header)).toBe("wrong-signature");
  expect(await reason(sale(), header.replace(`t=${T}`, `t=${T + 1}`))).toBe("wrong-signature");
});

test("a captured report is worthless after five minutes, and one from the future is refused", async () => {
  expect(await reason(sale(), byHand(sale()), NOW + 300_000)).toBe("accepted");
  expect(await reason(sale(), byHand(sale()), NOW + 301_000)).toBe("expired");
  expect(await reason(sale(), byHand(sale()), NOW - 301_000)).toBe("expired");
});

test("malformed headers are refused", async () => {
  const mac = byHand(sale()).split("v1=")[1]!;
  for (const h of ["x", `v1=${mac}`, `t=${T}`, `t=${T},t=${T},v1=${mac}`, `t=1e9,v1=${mac}`, `t=${T},v1=${mac.slice(2)}`, `t=${T},v1=${mac.toUpperCase()}`, `t=${T}${`,v1=${mac}`.repeat(5)}`, `t=${T},v1=${mac},${"x".repeat(600)}`])
    expect(await reason(sale(), h)).toBe("bad-signature-header");
});

test("a report with a bad field is refused whole, even when signed", async () => {
  for (const bad of [
    sale({ kind: "conversion" }), sale({ value: "497" }), sale({ value: -1 }), sale({ value: 1_000_000_001 }), sale({ value: null }),
    sale({ currency: "euro" }), sale({ refunded: 498 }), sale({ refunded: -1 }), sale({ refunded: undefined }),
    sale({ orderHash: "order-1042" }), sale({ orderId: "order-1042" }), sale({ site: "Shop.test/x" }), "[]", "null", "{", "",
  ])
    expect(await reason(bad, byHand(bad))).toBe("bad-sale");
  // A browser claim stops at 100,000; an ordinary order in rupiah does not.
  expect((await signed({ value: 1_500_000, currency: "IDR" })).sale.value).toBe(1_500_000);
  const big = sale({ note: "x".repeat(1100) });
  expect(await reason(big, byHand(big))).toBe("too-large");
});

test("while a secret is replaced both work, afterwards only the new one", async () => {
  const next = "test-secret-next-for-shop-a-0123456789";
  const both = () => [next, SECRET];
  for (const s of [SECRET, next]) expect((await verifySale(sale(), byHand(sale(), s), both, NOW)).ok).toBe(true);
  expect((await verifySale(sale(), byHand(sale(), SECRET), () => [next], NOW)).ok).toBe(false);
});

test("signing refuses bad input instead of sending it", async () => {
  await expect(signSale(order, "", NOW)).rejects.toThrow("secret");
  await expect(signSale(order, undefined as unknown as string, NOW)).rejects.toThrow("at least 32");
  await expect(signSale({ ...order, orderId: "jan@example.com" }, SECRET, NOW)).rejects.toThrow("orderId");
  await expect(signSale({ ...order, value: Number.NaN }, SECRET, NOW)).rejects.toThrow("value");
  await expect(signSale({ ...order, refunded: 500 }, SECRET, NOW)).rejects.toThrow("refunded");
});

test("the shop's report and the thank-you page's land on the same key", async () => {
  const { sale: s } = await signed();
  expect(conversionKey({ ...s, cid: "" })).toBe(conversionKey(claim()));
});

test("a browser cannot fake a sale: the shop's money wins in either order, the viewer stays", async () => {
  const fake = claim({ value: 99_999, currency: "USD" });
  const real = await signed();
  const want: SaleRow = {
    site: "shop.test", orderHash: claim().orderHash, source: "server", value: 497, currency: "EUR", refunded: 0, signedAt: T,
    viewer: "v".repeat(32), video: "offer", variant: "a",
  };
  expect(settleSale(settleSale(null, fake), real)).toEqual(want);
  expect(settleSale(settleSale(null, real), fake)).toEqual(want);
  // Alone it stays a claim, and a later browser cannot take over the order.
  const alone = settleSale(null, fake);
  expect(alone.source).toBe("browser");
  expect(settleSale(want, claim({ viewer: "x".repeat(32), video: "other" }))).toEqual(want);
  // The signed report is not accepted through the browser's door.
  expect(parseConversion(real.sale)).toBeNull();
});

test("repeats, late arrivals and refunds: the newest state of an order wins", async () => {
  const paid = await signed();
  const back = await signed({ refunded: 497 }, NOW + 60_000);
  const row = settleSale(null, paid);
  expect(settleSale(row, paid)).toEqual(row);
  const refunded = settleSale(row, back);
  expect(refunded.refunded).toBe(497);
  // The first report, delivered late or replayed, does not undo the refund.
  expect(settleSale(refunded, paid)).toEqual(refunded);
  const sameSecond = await signed({ refunded: 100 });
  expect(settleSale(settleSale(null, sameSecond), paid).refunded).toBe(100);
});

test("a refund survives a payment webhook that comes again, and clocks that differ", async () => {
  const minute = 60_000;
  const refunded = settleSale(settleSale(null, await signed()), await signed({ refunded: 497 }, NOW + 60 * minute));
  // Delivered again by the payment provider: the shop signs it afresh, an hour after the refund.
  const again = settleSale(refunded, await signed({}, NOW + 120 * minute));
  expect(again.refunded).toBe(497);
  expect(salesTotals([again]).EUR!.signed.value).toBe(0);
  // "Paid" signed by a server that runs 200 s ahead, the refund a minute later by one that is right.
  const ahead = settleSale(null, await signed({}, NOW + 200_000));
  expect(settleSale(ahead, await signed({ refunded: 497 }, NOW + minute))).toEqual({ ...ahead, refunded: 497 });
  // A corrected amount still wins, and is never less than zero after the refund.
  const lower = settleSale(refunded, await signed({ value: 400 }, NOW + 120 * minute));
  expect([lower.value, lower.refunded]).toEqual([400, 400]);
});

test("totals keep signed revenue apart from claims, per currency, refunds taken off", async () => {
  const rows = [
    settleSale(null, await signed({ value: 0.1 })),
    settleSale(null, await signed({ value: 0.2 })),
    settleSale(null, await signed({ refunded: 97 })),
    settleSale(null, claim({ value: 99_999 })),
    settleSale(null, claim({ value: 10, currency: "USD" })),
  ];
  expect(salesTotals(rows)).toEqual({
    EUR: { signed: { orders: 3, value: 400.3 }, claimed: { orders: 1, value: 99_999 } },
    USD: { signed: { orders: 0, value: 0 }, claimed: { orders: 1, value: 10 } },
  });
});
