import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("./check-sizes.mjs", import.meta.url));
const STYLE = `<meta name="viewport" content="width=device-width"><style>
  * { box-sizing: border-box; margin: 0 }
  .row { display: flex; align-items: center; gap: 8px }
  button, .track { border: 1px solid #888; background: #eee; height: 32px }
  .track { display: inline-flex; padding: 2px }
  .track button { border: 0; background: none; height: 100% }
</style>`;

const PAGES = {
  "/same": `<div class="row"><button>A</button><div class="track" role="group"><button>B</button><button>C</button></div></div>`,
  "/height": `<div class="row"><button>A</button><button style="height:36px">B</button></div>`,
  "/touch": `<style>@media (any-pointer: coarse) { .grow { height: 44px } }</style><div class="row"><button>A</button><button class="grow">B</button></div>`,
  "/centre": `<div class="row" style="align-items:start"><button>A</button><button style="margin-top:4px">B</button></div>`,
  "/padding": `<div class="row"><button>A</button><div class="track" role="group" style="height:auto;padding:4px"><button style="height:32px">B</button></div></div>`,
  "/sidebar": `<div class="row" style="align-items:start"><nav style="height:600px"><button>A</button></nav><main style="height:600px"><button style="height:40px">B</button></main></div>`,
  "/exempt": `<div class="row" data-size-ok="shows every size"><button>A</button><button style="height:40px">B</button></div>`,
  "/no-reason": `<div class="row" data-size-ok=""><button>A</button><button style="height:40px">B</button></div>`,
  "/within": `<div id="ok"><button>A</button></div><div class="row"><button>A</button><button style="height:40px">B</button></div>`,
  "/blank": `<p>Nothing here</p>`,
};

let server;
let base;

before(async () => {
  server = createServer((request, response) => {
    if (request.url === "/private") {
      response.writeHead(302, { location: "/same" }).end();
      return;
    }
    const body = PAGES[request.url];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(`<!doctype html>${STYLE}${body ?? ""}`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const run = (...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [CLI, "--base", base, ...args], (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, output: stdout + stderr });
    });
  });

test("a button and a segmented track of equal height pass everywhere", async () => {
  const { code, output } = await run("/same");
  assert.equal(code, 0, output);
  assert.equal(output.match(/^ok .*1 side-by-side pairs/gm)?.length, 3, output);
});

test("different heights fail and name both controls", async () => {
  const { code, output } = await run("/height");
  assert.equal(code, 1, output);
  assert.match(output, /height 32px vs 36px: <button> "A" beside <button> "B"/);
});

test("growth on touch fails on touch and passes with a mouse", async () => {
  const { code, output } = await run("/touch");
  assert.equal(code, 1, output);
  assert.match(output, /FAIL .*375px touch/);
  assert.match(output, /FAIL .*768px touch/);
  assert.match(output, /ok .*1280px mouse/);
});

test("equal heights on different centre lines fail", async () => {
  const { code, output } = await run("/centre");
  assert.equal(code, 1, output);
  assert.match(output, /centres 4px apart/);
});

test("a track is measured by its outer box, not its items", async () => {
  const { code, output } = await run("/padding");
  assert.equal(code, 1, output);
  assert.match(output, /height 32px vs 42px/);
});

test("controls in separate page columns are not a row", async () => {
  const { code, output } = await run("/sidebar");
  assert.equal(code, 0, output);
});

test("an exception needs a reason", async () => {
  assert.equal((await run("/exempt")).code, 0);
  assert.equal((await run("/no-reason")).code, 1);
});

test("--within limits the check to one region", async () => {
  assert.equal((await run("/within")).code, 1);
  assert.equal((await run("--within", "#ok", "/within")).code, 0);
});

test("an .html file is checked without a server", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "check-sizes-"));
  try {
    const file = path.join(folder, "my page.html");
    writeFileSync(file, `<!doctype html>${STYLE}${PAGES["/same"]}`);
    const same = await run(file);
    assert.equal(same.code, 0, same.output);
    writeFileSync(file, `<!doctype html>${STYLE}${PAGES["/height"]}`);
    assert.equal((await run(file)).code, 1);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("pages that cannot be checked never pass", async () => {
  for (const [page, message] of [
    ["/blank", /no visible controls/],
    ["/missing", /HTTP 404/],
    ["/private", /redirected to/],
  ]) {
    const { code, output } = await run(page);
    assert.equal(code, 2, output);
    assert.match(output, message);
  }
});
