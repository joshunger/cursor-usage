import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { floatRepr } from "../src/pyfmt.js";
import { eventRow, renderByDay, renderSummary, writeCsv } from "../src/report.js";

const SAMPLE = {
  timestamp: "1780526996230",
  model: "composer-2.5",
  kind: "USAGE_EVENT_KIND_INCLUDED_IN_PRO",
  tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1, totalCents: 12.5 },
  chargedCents: 12.5,
  requestsCosts: 1,
  isHeadless: false,
  owningUser: "42",
};
const META = { email: "you@example.com", start: "2026-06-01", end: "2026-06-08" };

test("eventRow extracts fields", () => {
  const r = eventRow(SAMPLE);
  assert.equal(r.model, "composer-2.5");
  assert.equal(r.input_tokens, 100);
  assert.equal(r.output_tokens, 20);
  assert.equal(r.value_cents, 12.5);
  assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(r.datetime_local, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.230000[+-]\d{2}:\d{2}$/);
});

test("eventRow tolerates empty input", () => {
  const r = eventRow({});
  assert.equal(r.input_tokens, 0);
  assert.equal(r.model, "");
  assert.equal(r.timestamp_ms, 0);
});

test("renderByDay totals", () => {
  const out = renderByDay([SAMPLE, SAMPLE], META);
  assert.ok(out.includes("BY DAY"));
  assert.ok(out.includes("TOTAL"));
  assert.ok(out.includes("200")); // 100 in-tokens * 2 events
});

test("renderSummary money", () => {
  const agg = { aggregations: [{ modelIntent: "composer-2.5", inputTokens: "1", outputTokens: "2", totalCents: 100 }] };
  const out = renderSummary(agg, META);
  assert.ok(out.includes("$1.00"));
  assert.ok(out.includes("composer-2.5"));
});

test("renderSummary matches the original layout", () => {
  const agg = { aggregations: [
    { modelIntent: "gpt", inputTokens: 4069043, outputTokens: 1041967, totalCents: 4365 },
    { modelIntent: "composer-2.5", inputTokens: 95638983, outputTokens: 13315470, totalCents: 46014 },
  ] };
  const lines = renderSummary(agg, META).split("\n");
  assert.equal(lines[3], "Included value used : $503.79   (compute consumed; included in plan)");
  assert.equal(lines[7], "model                                  $ value        in tok     out tok");
  assert.equal(lines[9], "composer-2.5                            460.14    95,638,983  13,315,470");
  assert.equal(lines[10], "gpt                                      43.65     4,069,043   1,041,967");
});

test("writeCsv", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-usage-test-"));
  try {
    const file = path.join(dir, "out.csv");
    assert.equal(writeCsv([SAMPLE, { ...SAMPLE, model: "a,b", tokenUsage: {}, chargedCents: 0 }], file), 2);
    const lines = fs.readFileSync(file, "utf8").split("\r\n");
    assert.equal(lines[0], "datetime_local,timestamp_ms,date,model,kind,input_tokens,output_tokens,"
      + "cache_read_tokens,cache_write_tokens,value_cents,charged_cents,requests_costs,is_headless,owning_user");
    assert.ok(lines[1].includes("composer-2.5"));
    assert.ok(lines[1].endsWith(",100,20,5,1,12.5,12.5,1,False,42"));
    assert.ok(lines[2].includes(',"a,b",'));
    assert.ok(lines[2].endsWith(",0,0,0,0,0.0,0.0,1,False,42"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("floatRepr matches Python repr", () => {
  for (const [x, s] of [[0, "0.0"], [12.5, "12.5"], [100, "100.0"], [0.0001, "0.0001"],
    [0.00001, "1e-05"], [1e16, "1e+16"], [123456789012345.6, "123456789012345.6"], [-2.5, "-2.5"]]) {
    assert.equal(floatRepr(x), s);
  }
});
