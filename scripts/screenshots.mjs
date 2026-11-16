// Reproducible README screenshots. Run `npm run dev` in another terminal, then `npm run screenshots`.
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("playwright");
const base = process.env.BASE || "http://127.0.0.1:5184/";
const out = process.env.OUT || "docs";
const browser = await chromium.launch();
const errors = [];

async function shot(name, query, { device, viewport = { width: 1440, height: 1000 }, full = false, clip, before } = {}) {
  const ctx = await browser.newContext(device ? { ...devices[device], viewport, deviceScaleFactor: 2 } : { viewport, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(base + query, { waitUntil: "networkidle" });
  await page.waitForSelector("html[data-ready='1']", { timeout: 20000 });
  await page.waitForTimeout(300);
  if (before) await before(page);
  const target = clip ? page.locator(clip) : page;
  await target.screenshot({ path: `${out}/${name}.png`, fullPage: full && !clip });
  await ctx.close();
}

await shot("overview", "?run=day,card", { viewport: { width: 1280, height: 1500 } });
await shot("card-redaction", "?run=card", { viewport: { width: 1200, height: 900 }, clip: "section[aria-labelledby=h-trace]" });
await shot("outage-breaker", "?run=outage", { viewport: { width: 1200, height: 900 }, clip: "section[aria-labelledby=h-trace]" });
await shot("budget-block", "?run=budget", { viewport: { width: 1200, height: 900 }, clip: "section[aria-labelledby=h-trace]" });
await shot("dashboard", "?run=day", { viewport: { width: 1440, height: 1000 }, clip: ".grid > .col:last-child" });
await shot("mobile", "?run=day,card", { device: "iPhone 13", viewport: { width: 390, height: 2400 } });
await browser.close();
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("no console errors");
