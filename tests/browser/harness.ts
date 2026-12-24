/**
 * The real player in a real browser: the built dist/keepwatch.js, video files
 * made by ffmpeg with a known length, and a collector that keeps what it gets.
 * Nothing leaves this machine.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

export type Message = Record<string, unknown>;

const MEDIA = join(tmpdir(), "keepwatch-browser-media");

/** An H.264 file of exactly `seconds`, with a tone so the browser treats it as audible. Made once. */
function clip(seconds: number, size = "320x180"): string {
  mkdirSync(MEDIA, { recursive: true });
  const file = join(MEDIA, `${seconds}-${size}.mp4`);
  if (!existsSync(file)) {
    execFileSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `testsrc=size=${size}:rate=10:duration=${seconds}`,
      "-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-t", String(seconds), "-movflags", "+faststart", file,
    ]);
  }
  return file;
}

export const LENGTHS = [6, 29.5, 75, 200];

export function serve() {
  const messages: Message[] = [];
  for (const s of LENGTHS) clip(s);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/collect") {
        messages.push(JSON.parse(await req.text()) as Message);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/keepwatch.js") return new Response(Bun.file(join(import.meta.dir, "../../dist/keepwatch.js")));
      const video = url.pathname.match(/^\/v\/([\d.]+)\.mp4$/);
      if (video) {
        const file = Bun.file(clip(Number(video[1])));
        const range = req.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/);
        const from = range ? Number(range[1]) : 0;
        const to = range && range[2] ? Number(range[2]) : file.size - 1;
        return new Response(file.slice(from, to + 1), {
          status: range ? 206 : 200,
          headers: {
            "content-type": "video/mp4",
            "accept-ranges": "bytes",
            ...(range ? { "content-range": `bytes ${from}-${to}/${file.size}` } : {}),
          },
        });
      }
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
      // Every other path is a page whose body is in ?body=, so a test reads top to bottom.
      const body = url.searchParams.get("body") ?? "";
      return new Response(
        `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0">${body}<script>
window.kwEvents=[];
for (const n of ["ready","play","unmute","pause","progress","cta-shown","cta-click","ended","error","conversion","seek"])
  window.addEventListener("keepwatch:"+n, (e) => window.kwEvents.push({ name: n, ...e.detail }));
</script><script src="/keepwatch.js"></script></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  return { origin: `http://localhost:${server.port}`, messages, stop: () => server.stop(true) };
}

export async function launch(): Promise<Browser> {
  // Google Chrome, not Chromium: the test clips are H.264. The default autoplay policy is kept on purpose.
  return chromium.launch({ channel: "chrome", headless: true, args: ["--mute-audio"] });
}

export const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } as const;

export async function open(ctx: BrowserContext, origin: string, body: string, path = "/watch"): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`${origin}${path}?body=${encodeURIComponent(body)}`);
  return page;
}

export const phase = (page: Page) => page.locator("keep-watch").getAttribute("data-phase");

export async function untilPhase(page: Page, want: string, timeout = 10_000) {
  await page.waitForFunction((w) => document.querySelector("keep-watch")?.getAttribute("data-phase") === w, want, { timeout });
}

/** The <video> inside the player's shadow root. */
export const media = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector("keep-watch")!.shadowRoot!.querySelector("video")!;
    return { time: v.currentTime, duration: v.duration, paused: v.paused, muted: v.muted, rate: v.playbackRate };
  });

export const events = (page: Page, name?: string) =>
  page.evaluate((n) => (window as unknown as { kwEvents: { name: string; percent?: number }[] }).kwEvents.filter((e) => !n || e.name === n), name);

/** How full the bar is, 0 to 1. */
export const bar = (page: Page) => page.evaluate(() => Number((document.querySelector("keep-watch") as HTMLElement).style.getPropertyValue("--kw-p")));

export async function until(what: string, ok: () => boolean | Promise<boolean>, timeout = 10_000) {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > timeout) throw new Error(`timed out: ${what}`);
    await Bun.sleep(50);
  }
}
