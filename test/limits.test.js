import assert from "node:assert/strict";
import { test } from "node:test";

import { renderLimits } from "../src/report.js";

const PRIMARY = {
  billingCycleStart: "1783126408000",
  billingCycleEnd: "1785804808000",
  planUsage: {
    totalSpend: 1047,
    includedSpend: 1047,
    remaining: 38953,
    limit: 40000,
    autoPercentUsed: 1.047,
    apiPercentUsed: 0,
    totalPercentUsed: 0.698,
  },
  enabled: true,
};

const FALLBACK = {
  billingCycleStart: "2026-07-04T00:53:28.000Z",
  billingCycleEnd: "2026-08-04T00:53:28.000Z",
  membershipType: "ultra",
  isUnlimited: false,
  individualUsage: {
    plan: {
      enabled: true,
      used: 1002,
      limit: 40000,
      remaining: 38998,
      autoPercentUsed: 1.002,
      apiPercentUsed: 0,
      totalPercentUsed: 0.668,
    },
  },
};

const withPlan = (changes) => ({ ...PRIMARY, planUsage: { ...PRIMARY.planUsage, ...changes } });

test("primary shape renders buckets and money", () => {
  const out = renderLimits(PRIMARY);
  assert.ok(out);
  for (const s of ["Composer / Auto", "Other models", "1.0% used", "99.0% left",
    "$10.47 of $400.00 used", "($389.53 left)", "resets 2026-08-04"]) {
    assert.ok(out.includes(s), s);
  }
});

test("fallback shape renders", () => {
  const out = renderLimits(FALLBACK);
  assert.ok(out.includes("resets 2026-08-04"));
  assert.ok(out.includes("$10.02 of $400.00"));
});

test("zero percents give an empty bar", () => {
  const out = renderLimits(withPlan({ autoPercentUsed: 0, apiPercentUsed: 0 }));
  assert.ok(out.includes("0.0% used"));
  assert.ok(out.includes("100.0% left"));
  assert.ok(out.includes("[..............................]"));
});

test("percent over 100 gives a full bar", () => {
  const out = renderLimits(withPlan({ autoPercentUsed: 103.5 }));
  assert.ok(out.includes("[##############################]"));
  assert.ok(out.includes("103.5% used"));
  assert.ok(out.includes("0.0% left"));
});

test("unlimited has no bars", () => {
  const out = renderLimits({ ...PRIMARY, isUnlimited: true });
  assert.ok(out.includes("unlimited usage"));
  assert.ok(!out.split("unlimited")[1].includes("["));
});

test("missing plan returns null", () => {
  assert.equal(renderLimits({ enabled: true }), null);
  assert.equal(renderLimits({}), null);
});

test("enabled false returns null", () => {
  assert.equal(renderLimits({ ...PRIMARY, enabled: false }), null);
  const payload = structuredClone(FALLBACK);
  payload.individualUsage.plan.enabled = false;
  assert.equal(renderLimits(payload), null);
});

test("zero limit has no money line", () => {
  const out = renderLimits(withPlan({ limit: 0 }));
  assert.ok(out);
  assert.ok(!out.includes("$"));
});

test("string numbers are tolerated", () => {
  const out = renderLimits(withPlan({ totalSpend: "1047", limit: "40000", remaining: "38953" }));
  assert.ok(out.includes("$10.47 of $400.00 used"));
});

test("garbage reset date omits resets", () => {
  const out = renderLimits({ ...PRIMARY, billingCycleEnd: "not-a-date" });
  assert.ok(out);
  assert.ok(!out.includes("resets"));
});

test("remaining is derived when missing", () => {
  const payload = withPlan({});
  delete payload.planUsage.remaining;
  assert.ok(renderLimits(payload).includes("($389.53 left)"));
});

test("null totalSpend falls back to used", () => {
  assert.ok(renderLimits(withPlan({ totalSpend: null, used: 1002 })).includes("$10.02 of $400.00 used"));
});

test("null remaining is derived from limit", () => {
  assert.ok(renderLimits(withPlan({ remaining: null })).includes("($389.53 left)"));
});
