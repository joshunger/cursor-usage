import assert from "node:assert/strict";
import { test } from "node:test";

import { BASE, CursorAPIError, CursorClient } from "../src/api.js";
import { useLocalOnly } from "./helpers.js";

useLocalOnly();

test("redirect is an HTTP error and the cookie is not forwarded", async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.get("Cookie"), "WorkosCursorSessionToken=demo-user%3A%3Ademo-session");
    return new Response(null, { status: 302, headers: { Location: "https://elsewhere.invalid/" } });
  };
  await assert.rejects(new CursorClient("demo-user::demo-session").me(), (err) => {
    assert.ok(err instanceof CursorAPIError);
    assert.equal(err.message, "HTTP 302 from https://cursor.com/api/auth/me");
    assert.equal(err.status, 302);
    return true;
  });
  assert.deepEqual(requests, [BASE + "/api/auth/me"]);
});

test("POST sends JSON body with Origin header", async () => {
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  assert.deepEqual(await new CursorClient("u::t").currentPeriodUsage(), { ok: true });
  assert.equal(seen.url, BASE + "/api/dashboard/get-current-period-usage");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.body, "{}");
  assert.equal(seen.init.headers.get("Origin"), BASE);
  assert.equal(seen.init.headers.get("Content-Type"), "application/json");
});

test("empty body is an empty object", async () => {
  globalThis.fetch = async () => new Response("", { status: 200 });
  assert.deepEqual(await new CursorClient("u::t").me(), {});
});

test("allEvents paginates until the reported total", async () => {
  const pages = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    pages.push(body.page);
    const rows = body.page <= 2 ? [{ n: body.page * 2 - 1 }, { n: body.page * 2 }] : [{ n: 5 }];
    return new Response(JSON.stringify({ totalUsageEventsCount: "5", usageEventsDisplay: rows }));
  };
  const progress = [];
  const { events, total } = await new CursorClient("u::t").allEvents(42, 1, 2, {
    pageSize: 2, progress: (a, b) => progress.push([a, b]),
  });
  assert.equal(total, 5);
  assert.deepEqual(events.map((e) => e.n), [1, 2, 3, 4, 5]);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.deepEqual(progress, [[2, 5], [4, 5], [5, 5]]);
});
