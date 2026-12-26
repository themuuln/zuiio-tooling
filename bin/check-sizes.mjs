#!/usr/bin/env node
/**
 * Opens pages at phone, tablet (both touch) and desktop (mouse) sizes and
 * fails when controls in the same row differ in height or centre line.
 *
 * Exit codes: 0 consistent, 1 mismatches, 2 the page could not be checked.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { measureControlRows } from "./control-sizes.mjs";

const USAGE = `Usage: zuiio-check-sizes [options] <url, path or .html file...>

  --base <url>           origin for paths such as /settings
  --within <selector>    check only this part of each page
  --storage-state <file> Playwright storage state, for signed-in pages
  --tolerance <px>       allowed difference (default 1)
  --help

Needs a running app (or an .html file), Google Chrome (or CHROME_PATH) and playwright-core,
playwright or @playwright/test in the project.
Allow a deliberate difference with data-size-ok="reason" on the control or row.`;

// Rows often wrap at 375px, so 768px touch is what catches controls that only
// grow on touch while still sitting side by side.
const VIEWPORTS = [
  { name: "375px touch", viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true },
  { name: "768px touch", viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true },
  { name: "1280px mouse", viewport: { width: 1280, height: 900 } },
];

async function loadChromium() {
  const project = createRequire(path.join(process.cwd(), "package.json"));
  const own = createRequire(import.meta.url);
  for (const require of [project, own]) {
    for (const name of ["playwright-core", "playwright", "@playwright/test"]) {
      try {
        return require(name).chromium;
      } catch (error) {
        if (error.code !== "MODULE_NOT_FOUND") throw error;
      }
    }
  }
  throw new Error("playwright-core not found. Run: pnpm add -D playwright-core");
}

/** Lazy routes paint controls in steps, so wait until two reads agree. */
async function settledReport(page, { tolerance, within }) {
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const root = page.locator(within).first();
  await root.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {
    throw new Error(`${within} is not visible on this page`);
  });
  const deadline = Date.now() + 10_000;
  let previous = "";
  for (;;) {
    const report = await root.evaluate(measureControlRows, { tolerance });
    const current = JSON.stringify(report);
    if (report.controls > 0 && current === previous) return report;
    if (Date.now() > deadline) {
      throw new Error(report.controls ? "layout never settled" : "no visible controls; is this the right page?");
    }
    previous = current;
    await page.waitForTimeout(300);
  }
}

async function check(chromium, url, { name, ...device }, { storageState, ...options }) {
  // One browser per check: Chrome 159 exits as soon as any context closes.
  const browser = await chromium.launch({
    channel: process.env.CHROME_PATH ? undefined : "chrome",
    executablePath: process.env.CHROME_PATH,
  });
  try {
    const page = await browser.newPage({ ...device, reducedMotion: "reduce", storageState });
    const response = await page.goto(url, { waitUntil: "load" });
    if (response && !url.startsWith("file:") && !response.ok()) throw new Error(`HTTP ${response.status()}`);
    const pathOf = (value) => new URL(value).pathname.replace(/\/$/, "");
    const assertSamePage = () => {
      if (pathOf(page.url()) !== pathOf(url)) {
        throw new Error(`redirected to ${page.url()}; pass that URL, or --storage-state if it needs sign-in`);
      }
    };
    assertSamePage();
    const report = await settledReport(page, options);
    assertSamePage();
    return report;
  } finally {
    await browser.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string" },
      within: { type: "string", default: "body" },
      "storage-state": { type: "string" },
      tolerance: { type: "string", default: "1" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length === 0) throw new Error(`no pages given\n\n${USAGE}`);
  const tolerance = Number(values.tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("--tolerance must be a number of pixels");
  const urls = positionals.map((target) => {
    if (/\.html?$/.test(target) && existsSync(target)) return pathToFileURL(target).href;
    if (!URL.canParse(target, values.base)) throw new Error(`${target} is not a full URL; pass --base <origin>`);
    return new URL(target, values.base).href;
  });

  const chromium = await loadChromium();
  const options = { tolerance, within: values.within, storageState: values["storage-state"] };
  let code = 0;
  for (const url of urls) {
    for (const device of VIEWPORTS) {
      const label = `${url} @ ${device.name}`;
      try {
        const report = await check(chromium, url, device, options);
        if (report.issues.length === 0) {
          console.log(`ok    ${label} (${report.controls} controls, ${report.rows} side-by-side pairs)`);
          continue;
        }
        code = Math.max(code, 1);
        console.log(`FAIL  ${label}`);
        for (const issue of report.issues) console.log(`      ${issue}`);
      } catch (error) {
        code = 2;
        console.error(`ERROR ${label}: ${String(error.message).split("\n")[0]}`);
      }
    }
  }
  if (code === 1) {
    console.log(
      "\nFix: use the same component and size token for controls in a row. Set height on the outer box, not item height plus padding.",
    );
  }
  return code;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`zuiio-check-sizes: ${error.message}`);
    process.exitCode = 2;
  },
);
