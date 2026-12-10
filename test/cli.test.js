import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";

import { BASE } from "../src/api.js";
import { sources } from "../src/auth.js";
import { main } from "../src/cli.js";
import { captureIO, makeJwt, useLocalOnly } from "./helpers.js";

const jwt = (claims) => makeJwt(claims);
const COOKIE = "demo-user::" + jwt({ sub: "demo-user", type: "web", exp: 2000 });
const AUTH_LOG = "credentials: $CURSOR_SESSION_TOKEN (expiry: 1970-01-01)";
const AGG = { aggregations: [{ modelIntent: "composer", totalCents: 123 }] };
const LIMITS = { planUsage: { autoPercentUsed: 36.7, apiPercentUsed: 12.4 } };
const CURRENT = "/api/dashboard/get-current-period-usage";
const FALLBACK = "/api/usage-summary";
const ME = "/api/auth/me";
const AGGREGATED = "/api/dashboard/get-aggregated-usage-events";
const EVENTS = "/api/dashboard/get-filtered-usage-events";
const dumps = (v) => JSON.stringify(v, null, 2);

const ctx = useLocalOnly();

beforeEach(() => {
  sources.fromEnv = () => COOKIE;
  sources.fromCursorAgentLogin = () => null;
});

class HttpStatus {
  constructor(status) {
    this.status = status;
  }
}

/** Route fake HTTP responses by path; returns {routes, calls}. */
function fakeHttp() {
  const routes = { [ME]: { id: 42, email: "you@example.com" }, [AGGREGATED]: AGG, [CURRENT]: LIMITS };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const p = url.slice(BASE.length).split("?")[0];
    calls.push({ path: p, body: init.body ? JSON.parse(init.body) : undefined, cookie: init.headers.get("Cookie") });
    if (!Object.hasOwn(routes, p)) throw new Error(`unexpected path ${p}`);
    const result = typeof routes[p] === "function" ? routes[p](init) : routes[p];
    if (result instanceof HttpStatus) return new Response("rejected", { status: result.status });
    return new Response(JSON.stringify(result), { status: 200 });
  };
  return { routes, calls, paths: () => calls.map((c) => c.path) };
}

async function run(argv) {
  const io = captureIO();
  const code = await main(argv, io);
  return { code, out: io.out, err: io.err };
}

for (const [payload, expected] of [
  [LIMITS, "composer 37% · other 12%"],
  [{ individualUsage: { plan: { apiPercentUsed: 0 } } }, "other 0%"],
  [{ isUnlimited: true }, "unlimited"],
]) {
  test(`short validates identity then calls current period (${expected})`, async () => {
    const http = fakeHttp();
    http.routes[CURRENT] = payload;
    assert.deepEqual(await run(["--json", "--format", "short", "--by-day"]), { code: 0, out: expected + "\n", err: "" });
    assert.deepEqual(http.paths(), [ME, CURRENT]);
  });
}

test("short falls back when primary has no percentages", async () => {
  const http = fakeHttp();
  http.routes[CURRENT] = { planUsage: { totalSpend: 1200 } };
  http.routes[FALLBACK] = LIMITS;
  const r = await run(["--format", "short"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, "composer 37% · other 12%\n");
  assert.deepEqual(http.paths(), [ME, CURRENT, FALLBACK]);
});

test("short fails when limits are unavailable", async () => {
  const http = fakeHttp();
  http.routes[CURRENT] = http.routes[FALLBACK] = {};
  assert.deepEqual(await run(["--format", "short"]),
    { code: 1, out: "", err: "cursor-usage: cycle limits are unavailable\n" });
  assert.deepEqual(http.paths(), [ME, CURRENT, FALLBACK]);
});

for (const options of [["--format", "json"], ["--format", "short", "--json"]]) {
  test(`json alias only fetches aggregated usage (${options.join(" ")})`, async () => {
    const http = fakeHttp();
    const r = await run(["--days", "7", ...options]);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), AGG);
    assert.equal(r.err, "");
    assert.deepEqual(http.paths(), [ME, AGGREGATED]);
  });
}

for (const [args, plan, expected] of [
  [["--warn", "30"], { autoPercentUsed: 36.7 }, 1],
  [["--warn", "37"], { autoPercentUsed: 36.7 }, 0],
  [["--warn"], { apiPercentUsed: "70" }, 1],
  [["--warn", "70"], { autoPercentUsed: 12.4, apiPercentUsed: null }, 0],
  [["--warn", "0"], { apiPercentUsed: 0 }, 1],
]) {
  test(`plain warn prints output (${args.join(" ")} ${JSON.stringify(plan)})`, async () => {
    const http = fakeHttp();
    http.routes[CURRENT] = { planUsage: plan };
    const r = await run(["--days", "7", ...args]);
    assert.equal(r.code, expected);
    assert.match(r.out, /CURSOR USAGE/);
    assert.equal(r.err, "");
  });
}

for (const [options, expectedOutput] of [
  [["--format", "short"], "composer 37% · other 12%\n"],
  [["--json"], dumps(AGG) + "\n"],
  [["--limits-json"], dumps(LIMITS) + "\n"],
]) {
  test(`warn with other formats (${options.join(" ")})`, async () => {
    const http = fakeHttp();
    assert.deepEqual(await run(["--days", "7", "--warn", "36", ...options]),
      { code: 1, out: expectedOutput, err: "" });
    assert.deepEqual(http.paths(), options.includes("--json") ? [ME, AGGREGATED, CURRENT] : [ME, CURRENT]);
  });
}

for (const options of [[], ["--json"], ["--limits-json"]]) {
  test(`warn falls back when primary has no percentages (${options.join(" ")})`, async () => {
    const http = fakeHttp();
    http.routes[CURRENT] = { planUsage: { apiPercentUsed: null, autoPercentUsed: "NaN" } };
    http.routes[FALLBACK] = LIMITS;
    const r = await run(["--days", "7", "--warn", "36", ...options]);
    assert.equal(r.code, 1);
    assert.equal(r.err, "");
    assert.deepEqual(http.paths().slice(-2), [CURRENT, FALLBACK]);
  });
}

test("unlimited plan does not trigger a warning", async () => {
  const http = fakeHttp();
  http.routes[CURRENT] = { ...LIMITS, isUnlimited: true };
  assert.deepEqual(await run(["--format", "short", "--warn", "0"]), { code: 0, out: "unlimited\n", err: "" });
});

for (const [options, marker] of [[[], "CURSOR USAGE"], [["--json"], "aggregations"]]) {
  test(`warn requires limits after printing output (${marker})`, async () => {
    const http = fakeHttp();
    http.routes[CURRENT] = http.routes[FALLBACK] = {};
    const r = await run(["--days", "7", "-v", "--warn", ...options]);
    assert.equal(r.code, 1);
    assert.ok(r.out.includes(marker));
    assert.deepEqual(r.err.split("\n").filter(Boolean), [AUTH_LOG, "cursor-usage: cycle limits are unavailable"]);
  });
}

test("plain verbose reports optional limits failure", async () => {
  const http = fakeHttp();
  http.routes[CURRENT] = http.routes[FALLBACK] = {};
  const r = await run(["--days", "7", "-v"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /CURSOR USAGE/);
  assert.equal(r.err, AUTH_LOG + "\nlimits: unavailable (cycle limits are unavailable)\n");
});

test("missing session keeps exit two", async () => {
  sources.fromEnv = () => null;
  assert.deepEqual(await run([]), {
    code: 2,
    out: "",
    err: "cursor-usage: no usable Cursor session\n"
      + "  $CURSOR_SESSION_TOKEN: not found\n"
      + "  session file: not found\n"
      + "  macOS keychain: not found\n"
      + "  cursor-agent login: not found\n"
      + "  OS keyring: not found\n"
      + "  Firefox: not found\n"
      + "  Cursor state DB: not found\n"
      + "run `cursor-agent login`\n",
  });
});

test("all fail reports local filters and server rejection", async () => {
  const http = fakeHttp();
  http.routes[ME] = new HttpStatus(403);
  sources.fromEnv = () => jwt({ type: "api_key_token", sub: "demo-user", exp: 2000 });
  sources.fromSessionFile = () => jwt({ type: "web", sub: "demo-user", exp: 1059 });
  sources.fromMacosKeychain = () => COOKIE;
  sources.fromCursorAgentLogin = () => "demo-user::invalid";
  sources.fromFirefox = () => [COOKIE.replace("::", "%3A%3A")];
  sources.fromStateDb = () => ["cursor:synthetic+/="];
  assert.deepEqual(await run([]), {
    code: 2,
    out: "",
    err: "cursor-usage: no usable Cursor session\n"
      + "  $CURSOR_SESSION_TOKEN: api-key token\n"
      + "  session file: expired 1970-01-01\n"
      + "  macOS keychain: rejected by cursor.com\n"
      + "  cursor-agent login: undecodable\n"
      + "  OS keyring: not found\n"
      + "  Firefox: rejected by cursor.com\n"
      + "  Cursor state DB: encrypted\n"
      + "run `cursor-agent login`\n",
  });
  assert.deepEqual(http.paths(), [ME]);
});

test("identity with no user id keeps exit two", async () => {
  const http = fakeHttp();
  http.routes[ME] = {};
  const r = await run([]);
  assert.equal(r.code, 2);
  assert.equal(r.out, "");
  assert.ok(r.err.includes("  $CURSOR_SESSION_TOKEN: rejected by cursor.com\n"));
});

for (const [status, reason] of [[401, "HTTP 401"], [403, "HTTP 403"], [200, "auth/me returned no id"]]) {
  test(`rejected override falls through without retrying the same token (${status})`, async () => {
    const duplicate = COOKIE.split("::")[1];
    sources.fromSessionFile = () => duplicate;
    const freshCookie = "browser::" + jwt({ sub: "browser", type: "web", exp: 87_000 });
    sources.fromFirefox = () => [freshCookie];
    const staleHeader = "WorkosCursorSessionToken=" + COOKIE.replace("::", "%3A%3A");
    const freshHeader = "WorkosCursorSessionToken=" + freshCookie.replace("::", "%3A%3A");
    const http = fakeHttp();
    http.routes[ME] = (init) => {
      if (init.headers.get("Cookie") === staleHeader) return status === 200 ? {} : new HttpStatus(status);
      return { id: 42 };
    };
    const r = await run(["-v", "--format", "short"]);
    assert.equal(r.code, 0);
    assert.deepEqual(http.calls.map((c) => [c.path, c.cookie]),
      [[ME, staleHeader], [ME, freshHeader], [CURRENT, freshHeader]]);
    assert.equal(r.out, "composer 37% · other 12%\n");
    assert.equal(r.err, `credentials: $CURSOR_SESSION_TOKEN rejected by cursor.com (${reason})\n`
      + "credentials: Firefox (expiry: 1970-01-02)\n");
  });
}

for (const options of [["--format", "bad"], ["--warn", "bad"], ["--start", "bad"],
  ["--end", "2026-02-29"], ["--month", "2026-13"], ["--bogus"]]) {
  test(`bad args use the argparse exit (${options.join(" ")})`, async () => {
    sources.fromEnv = () => assert.fail("unexpected credential lookup");
    const r = await run(options);
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
    assert.match(r.err, /cursor-usage: error:/);
  });
}

for (const [respond, message] of [
  [async () => new Response(COOKIE, { status: 500 }), "HTTP 500 from https://cursor.com/api/auth/me"],
  [async () => { throw new TypeError(COOKIE); }, "could not reach https://cursor.com/api/auth/me"],
  [async () => new Response("not json " + COOKIE), "invalid request or JSON response from https://cursor.com/api/auth/me"],
]) {
  test(`request errors are one line and do not expose the cookie (${message})`, async () => {
    globalThis.fetch = respond;
    assert.deepEqual(await run([]), { code: 1, out: "", err: "cursor-usage: " + message + "\n" });
  });
}

test("by-day and CSV keep progress and share the event fetch", async () => {
  const http = fakeHttp();
  http.routes[EVENTS] = { totalUsageEventsCount: 1, usageEventsDisplay: [{ model: "composer" }] };
  const dest = path.join(ctx.tmp, "usage.csv");
  const r = await run(["--month", "2026-06", "--by-day", "--csv", dest, "--page-size", "7"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /CURSOR USAGE BY DAY/);
  assert.match(r.out, /Wrote 1 events/);
  assert.equal(r.err, "\r[events] 1/1\n");
  assert.match(fs.readFileSync(dest, "utf8"), /composer/);
  assert.deepEqual(http.paths(), [ME, AGGREGATED, CURRENT, EVENTS]);
  assert.equal(http.calls.at(-1).body.pageSize, 7);
});

test("explicit dates keep an inclusive UTC window", async () => {
  const http = fakeHttp();
  const r = await run(["--json", "--start", "2026-06-03", "--end", "2026-06-07", "--month", "2026-05", "--days", "7"]);
  assert.equal(r.code, 0);
  assert.deepEqual(http.paths(), [ME, AGGREGATED]);
  const { body } = http.calls.at(-1);
  assert.equal(Number(body.startDate), Date.UTC(2026, 5, 3));
  assert.equal(Number(body.endDate), Date.UTC(2026, 5, 8));
});

test("default window uses the billing start from /api/usage", async () => {
  const http = fakeHttp();
  http.routes["/api/usage"] = { startOfMonth: "2026-06-04T00:53:28.000Z" };
  const r = await run([]);
  assert.equal(r.code, 0);
  assert.match(r.out, /you@example\.com {2}\| {2}2026-06-04 -> /);
  assert.equal(Number(http.calls.find((c) => c.path === AGGREGATED).body.startDate),
    Date.parse("2026-06-04T00:53:28.000Z"));
});

test("help and version exit zero", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /^usage: cursor-usage/);
  assert.deepEqual(await run(["-V"]), { code: 0, out: "cursor-usage 0.3.0\n", err: "" });
});
