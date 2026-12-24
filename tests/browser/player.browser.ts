/**
 * The player in real Google Chrome, against files of a known length.
 * Needs Google Chrome and ffmpeg: `bun run test:browser`. Not part of `bun test`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Page } from "playwright-core";
import { bar, events, launch, LENGTHS, media, open, PHONE, phase, serve, until, untilPhase, type Message } from "./harness.ts";

let web: ReturnType<typeof serve>;
let chrome: Browser;
beforeAll(async () => {
  web = serve();
  chrome = await launch();
});
afterAll(async () => {
  await chrome?.close();
  web?.stop();
});

const part = (page: Page, selector: string) => page.locator("keep-watch").locator(selector);
const sent = (placement: string): Message[] => web.messages.filter((m) => m.placement === placement);
const last = (placement: string) => sent(placement).at(-1)!;
const withSound = async (page: Page) => {
  await untilPhase(page, "muted");
  await part(page, ".unmute").click();
  await untilPhase(page, "playing");
};
const key = async (page: Page, name: string) => {
  await part(page, ".rail").focus();
  await page.keyboard.press(name);
};

for (const seconds of LENGTHS) {
  test(`length: a ${seconds} s file shows, reports and finishes at its own length`, async () => {
    const id = `len-${Math.floor(seconds)}`;
    const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/${seconds}.mp4" bar="linear" collect="/collect" placement="${id}"></keep-watch>`);
    await withSound(page);
    expect((await media(page)).duration).toBeCloseTo(seconds, 0);
    expect(await part(page, ".rail").getAttribute("aria-valuemax")).toBe(String(Math.round(seconds)));
    await key(page, "End");
    await untilPhase(page, "ended");
    expect(await bar(page)).toBe(1);
    await until("the finished message", () => last(id)?.completed === true);
    expect(last(id)).toMatchObject({ durationSec: Math.floor(seconds), furthestSec: Math.floor(seconds), completed: true });
    // The jump to the end is not watching.
    expect(last(id).watchedSec as number).toBeLessThan(4);
  });
}

test("progress: each milestone once, in order, at normal and at double speed", async () => {
  await Promise.all(
    [["/v/6.mp4", 1], ["/v/29.5.mp4", 2]].map(async ([src, speed]) => {
      const id = `speed-${speed}`;
      const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="${src}" speed="${speed}" collect="/collect" placement="${id}"></keep-watch>`);
      await withSound(page);
      await untilPhase(page, "ended", 25_000);
      expect((await events(page, "progress")).map((e) => e.percent)).toEqual([25, 50, 75, 90]);
      await until("the finished message", () => last(id)?.completed === true);
      expect(last(id).watchedSec as number).toBeGreaterThanOrEqual((last(id).durationSec as number) - 1);
    }),
  );
});

test("progress: at 2x, positions a second apart still count as watched", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/200.mp4" speed="2" collect="/collect" placement="slow-ticks"></keep-watch>`);
  await withSound(page);
  // A background tab, or an embed, reports once a second: 2 s of video per report.
  const watched = await page.evaluate(async () => {
    const k = document.querySelector("keep-watch") as unknown as { s: { watched: number; last: number }; tick(s: number, d: number): void; media: { pause(): Promise<void> } };
    await k.media.pause();
    await new Promise((r) => setTimeout(r, 1700));
    const from = k.s.watched;
    const at = k.s.last;
    for (let i = 1; i <= 10; i++) k.tick(at + i * 2, 200);
    return k.s.watched - from;
  });
  expect(watched).toBeCloseTo(20, 1);
});

test("resume: asks at the saved time, continues there", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/75.mp4" video="resume" bar="linear" collect="/collect" placement="resume"></keep-watch>`);
  await withSound(page);
  await part(page, ".rail").focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(3000);
  const left = (await media(page)).time;
  await page.reload();
  await untilPhase(page, "resume");
  await part(page, ".panel .btn").first().click();
  await untilPhase(page, "playing");
  const now = (await media(page)).time;
  expect(now).toBeGreaterThan(left - 4);
  expect(now).toBeLessThan(left + 4);
  await until("the resumed message", () => last("resume")?.resumed === true);
});

test("resume: a finished file starts over instead of offering its last second", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/29.5.mp4" video="done" bar="linear"></keep-watch>`);
  await withSound(page);
  await key(page, "End");
  await untilPhase(page, "ended");
  await page.reload();
  await untilPhase(page, "muted");
  expect((await media(page)).time).toBeLessThan(5);
});

test("resume: a longer cut under the same id still offers the saved time", async () => {
  const context = await chrome.newContext();
  const page = await open(context, web.origin, `<keep-watch src="/v/29.5.mp4" video="recut" bar="linear"></keep-watch>`);
  await withSound(page);
  const seek = (to: number) => page.evaluate((s) => (document.querySelector("keep-watch") as unknown as { media: { seek(s: number): Promise<void> } }).media.seek(s), to);
  await seek(26.5);
  await until("the position is kept", () => page.evaluate(() => JSON.parse(localStorage.getItem("keepwatch:recut") ?? "{}").pos > 26));
  await page.evaluate(() => (document.querySelector("keep-watch") as unknown as { media: { pause(): Promise<void> } }).media.pause());
  await page.close();
  const again = await open(context, web.origin, `<keep-watch src="/v/200.mp4" video="recut" bar="linear"></keep-watch>`);
  await untilPhase(again, "resume");
});

test("progress: at 2x, a jump that lands a second later loses no watched time", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/200.mp4" speed="2" bar="linear"></keep-watch>`);
  await withSound(page);
  const watched = await page.evaluate(async () => {
    const k = document.querySelector("keep-watch") as unknown as { s: { watched: number }; tick(s: number, d: number): void; seekTo(s: number): void; media: { pause(): Promise<void>; seek(s: number): Promise<void> } };
    await k.media.pause();
    await new Promise((r) => setTimeout(r, 1700));
    k.media.seek = async () => {};
    k.seekTo(49);
    const from = k.s.watched;
    for (let i = 1; i <= 6; i++) k.tick(49 + i * 2, 200);
    return k.s.watched - from;
  });
  expect(watched).toBeCloseTo(12, 1);
});

test("the page's own font reaches the player the documented way", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<style>body { font-family: Georgia } keep-watch { font-family: inherit }</style><keep-watch src="/v/6.mp4"></keep-watch>`);
  await untilPhase(page, "muted");
  expect(await part(page, ".frame").evaluate((el) => getComputedStyle(el).fontFamily)).toBe("Georgia");
});

test("a new src starts a clean session: no length, sound or offer from the last video", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/200.mp4" cta-at="0:02" cta-href="#x" collect="/collect" placement="switch"></keep-watch>`);
  await withSound(page);
  await until("the offer", () => sent("switch").some((m) => m.ctaShown === true));
  await page.evaluate(() => document.querySelector("keep-watch")!.setAttribute("src", "/v/6.mp4"));
  await until("the second session", () => last("switch").video === "file-6");
  await untilPhase(page, "muted");
  expect(last("switch")).toMatchObject({ unmuted: false, ctaShown: false, completed: false, furthestSec: 0 });
  await until("its own length", async () => (await media(page)).duration === 6);
  expect(await page.evaluate(() => (document.querySelector("keep-watch") as unknown as { duration: number }).duration)).toBe(6);
});

test("an old position that arrives after a restart does not open the offer", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/75.mp4" cta-at="0:20" cta-href="#x" collect="/collect" placement="stale"></keep-watch>`);
  await withSound(page);
  // What an embed's late message does: the preview was at 0:30 when the viewer clicked.
  await page.evaluate(() => (document.querySelector("keep-watch") as unknown as { tick(s: number, d: number): void }).tick(30, 75));
  await page.waitForTimeout(2500);
  expect(await events(page, "cta-shown")).toHaveLength(0);
  expect(await page.evaluate(() => (document.querySelector("keep-watch") as unknown as { s: { furthest: number } }).s.furthest)).toBeLessThan(5);
});

for (const width of [240, 320, 360, 390, 430]) {
  test(`phone, ${width} px wide: every button is inside the player, none overlap, all respond to a tap`, async () => {
    const ctx = await chrome.newContext({ ...PHONE, viewport: { width, height: 800 } });
    const page = await open(ctx, web.origin, `<keep-watch src="/v/75.mp4" video="phone" bar="linear" chapters="0:00 Intro|0:20 Demo" captions="en=/a.vtt nl=/b.vtt"></keep-watch>`);
    await untilPhase(page, "muted");
    await part(page, ".unmute").tap();
    await untilPhase(page, "playing");
    const boxes = await page.evaluate(() =>
      [...document.querySelector("keep-watch")!.shadowRoot!.querySelectorAll(".controls .ctl")]
        .map((b) => b.getBoundingClientRect())
        .filter((r) => r.width > 0)
        .map((r) => ({ left: r.left, right: r.right, width: r.width, height: r.height })),
    );
    expect(boxes).toHaveLength(7);
    boxes.forEach((b, i) => {
      expect(b.left).toBeGreaterThanOrEqual(i ? boxes[i - 1]!.right - 0.5 : 0);
      expect(b.right).toBeLessThanOrEqual(width);
      expect(b.height).toBeGreaterThanOrEqual(40);
      expect(b.width).toBeGreaterThanOrEqual(width >= 320 ? 36 : 26);
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

    await part(page, '[aria-label="Sound off"]').tap();
    await until("muted", async () => (await media(page)).muted);
    const rail = (await part(page, ".rail").boundingBox())!;
    await page.touchscreen.tap(rail.x + rail.width / 2, rail.y + rail.height / 2);
    await until("half way", async () => Math.abs((await media(page)).time - 37.5) < 4);
    await part(page, '[aria-label="Full screen"]').tap();
    await until("full screen", () => page.evaluate(() => document.fullscreenElement !== null));
    await page.evaluate(() => document.exitFullscreen());
    await until("out of full screen", () => page.evaluate(() => document.fullscreenElement === null));
    await part(page, '.ctl[aria-label="Pause"]').tap();
    await untilPhase(page, "paused");
    expect((await media(page)).paused).toBe(true);
  });
}

test("conversion: one sale per order, credited to the viewer and video, also after a reload", async () => {
  const ctx = await chrome.newContext();
  const watch = await open(ctx, web.origin, `<keep-watch src="/v/75.mp4" video="offer" collect="/collect" placement="sale"></keep-watch>`);
  await withSound(watch);
  await until("a watch message", () => sent("sale").length > 0);
  const viewer = last("sale").viewer;
  const thanks = await open(ctx, web.origin, "<h1>Thanks</h1>", "/thanks");
  const convert = (page: Page, id: string) =>
    page.evaluate((order) => (window as unknown as { keepwatch: { convert(i: object): Promise<boolean> } }).keepwatch.convert({ value: 497, currency: "EUR", id: order }), id);
  const sales = () => web.messages.filter((m) => "value" in m);
  expect(await convert(thanks, "order-1042")).toBe(true);
  expect(await convert(thanks, "order-1042")).toBe(false);
  await thanks.reload();
  expect(await convert(thanks, "order-1042")).toBe(false);
  await until("the sale", () => sales().length > 0);
  await thanks.waitForTimeout(300);
  expect(sales()).toHaveLength(1);
  expect(sales()[0]).toMatchObject({ video: "offer", viewer, value: 497, currency: "EUR" });
  expect(JSON.stringify(sales()[0])).not.toContain("1042");
  expect(await convert(thanks, "order-1043")).toBe(true);
  await until("the second order", () => sales().length === 2);
});

test("leaving the page reports what was watched", async () => {
  const page = await open(await chrome.newContext(), web.origin, `<keep-watch src="/v/75.mp4" collect="/collect" placement="leave"></keep-watch>`);
  await withSound(page);
  await page.waitForTimeout(3200);
  await page.goto("about:blank");
  await until("the last message", () => (last("leave")?.watchedSec as number) >= 2);
});
