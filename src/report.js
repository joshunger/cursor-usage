// Turn raw API payloads into summaries, day breakdowns and CSV rows.

import fs from "node:fs";

import { fixed, floatRepr, grouped, isDict, pyFloat, pyInt, pyRound, truthy } from "./pyfmt.js";

// --- field extraction -----------------------------------------------------
function get(d, k, fallback) {
  return isDict(d) && Object.hasOwn(d, k) ? d[k] : fallback;
}

function i(d, k) {
  try {
    return pyInt(get(d, k, 0) || 0);
  } catch {
    return 0;
  }
}

function f(d, k) {
  try {
    return pyFloat(get(d, k, 0) || 0);
  } catch {
    return 0;
  }
}

const pad2 = (n) => String(n).padStart(2, "0");

function localDate(date) {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Python ``datetime.fromtimestamp(ms / 1000).astimezone().isoformat()``. */
function localIso(ms) {
  const date = new Date(Math.floor(ms));
  let out = `${localDate(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const micros = Math.round((ms - Math.floor(ms / 1000) * 1000) * 1000);
  if (micros) out += "." + String(micros).padStart(6, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `${out}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** Flatten one ``usageEventsDisplay`` entry into a plain object. */
export function eventRow(ev) {
  const tu = truthy(get(ev, "tokenUsage")) ? get(ev, "tokenUsage") : {};
  const tsMs = i(ev, "timestamp");
  const local = tsMs ? new Date(tsMs) : null;
  return {
    datetime_local: local ? localIso(tsMs) : "",
    timestamp_ms: tsMs,
    date: local ? localDate(local) : "",
    model: get(ev, "model", ""),
    kind: get(ev, "kind", ""),
    input_tokens: i(tu, "inputTokens"),
    output_tokens: i(tu, "outputTokens"),
    cache_read_tokens: i(tu, "cacheReadTokens"),
    cache_write_tokens: i(tu, "cacheWriteTokens"),
    value_cents: pyRound(f(tu, "totalCents"), 6),
    charged_cents: pyRound(f(ev, "chargedCents"), 6),
    requests_costs: get(ev, "requestsCosts", 0),
    is_headless: truthy(get(ev, "isHeadless", false)),
    owning_user: get(ev, "owningUser", ""),
  };
}

// --- formatting helpers ---------------------------------------------------
function money(cents) {
  return "$" + fixed(cents / 100, 2, true);
}

const n = grouped;
const rule = (width = 78) => "-".repeat(width);
const ljust = (s, w) => String(s).padEnd(w);
const rjust = (s, w) => String(s).padStart(w);

// --- summary (from aggregated endpoint) -----------------------------------
export function renderSummary(agg, meta) {
  const rows = get(agg, "aggregations", []) || [];
  const cents = (r) => f(r, "totalCents");
  const sum = (fn) => rows.reduce((acc, r) => acc + fn(r), 0);
  const total = sum(cents);
  const ti = sum((r) => i(r, "inputTokens"));
  const to = sum((r) => i(r, "outputTokens"));
  const tcr = sum((r) => i(r, "cacheReadTokens"));
  const tcw = sum((r) => i(r, "cacheWriteTokens"));

  const out = ["=".repeat(78)];
  out.push(`CURSOR USAGE  |  ${meta.email}  |  ${meta.start} -> ${meta.end}`);
  out.push("=".repeat(78));
  out.push(`Included value used : ${money(total)}   (compute consumed; included in plan)`);
  out.push(`Tokens   in=${n(ti)}  out=${n(to)}`);
  out.push(`         cacheRead=${n(tcr)}  cacheWrite=${n(tcw)}`);
  out.push(rule());
  out.push(ljust("model", 36) + rjust("$ value", 10) + rjust("in tok", 14) + rjust("out tok", 12));
  out.push(rule());
  const sorted = [...rows].sort((a, b) => cents(b) - cents(a));
  for (const r of sorted) {
    const model = get(r, "modelIntent", "?");
    out.push(
      ljust(model ?? "None", 36)
      + rjust(fixed(cents(r) / 100, 2, true), 10)
      + rjust(n(i(r, "inputTokens")), 14)
      + rjust(n(i(r, "outputTokens")), 12),
    );
  }
  return out.join("\n");
}

// --- per-day breakdown (from events) --------------------------------------
function dayLine(label, b) {
  return ljust(label, 12) + rjust(n(b.n), 9) + rjust(fixed(b.cents / 100, 2, true), 12)
    + rjust(n(b.in), 15) + rjust(n(b.out), 13);
}

export function renderByDay(events, meta) {
  const days = new Map();
  for (const ev of events) {
    const row = eventRow(ev);
    const d = row.date || "unknown";
    if (!days.has(d)) days.set(d, { n: 0, in: 0, out: 0, cents: 0 });
    const b = days.get(d);
    b.n += 1;
    b.in += row.input_tokens;
    b.out += row.output_tokens;
    b.cents += row.value_cents;
  }

  const out = ["=".repeat(78)];
  out.push(`CURSOR USAGE BY DAY  |  ${meta.email}  |  ${meta.start} -> ${meta.end}`);
  out.push("=".repeat(78));
  out.push(ljust("date", 12) + rjust("events", 9) + rjust("$ value", 12) + rjust("in tok", 15) + rjust("out tok", 13));
  out.push(rule());
  const tot = { n: 0, in: 0, out: 0, cents: 0 };
  for (const d of [...days.keys()].sort()) {
    const b = days.get(d);
    out.push(dayLine(d, b));
    for (const k of Object.keys(tot)) tot[k] += b[k];
  }
  out.push(rule());
  out.push(dayLine("TOTAL", tot));
  return out.join("\n");
}

// --- CSV ------------------------------------------------------------------
const FLOAT_FIELDS = new Set(["value_cents", "charged_cents"]);

function csvField(key, value) {
  let s;
  if (value === null || value === undefined) s = "";
  else if (typeof value === "boolean") s = value ? "True" : "False";
  else if (FLOAT_FIELDS.has(key)) s = floatRepr(value);
  else if (typeof value === "object") s = JSON.stringify(value);
  else s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function writeCsv(events, path) {
  const rows = events.map(eventRow);
  rows.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const fields = Object.keys(eventRow({}));
  const lines = [fields.join(",")];
  for (const row of rows) lines.push(fields.map((k) => csvField(k, row[k])).join(","));
  fs.writeFileSync(path, lines.map((line) => line + "\r\n").join(""), "utf8");
  return rows.length;
}

// --- cycle limits (from get-current-period-usage / usage-summary) --------
function optionalF(d, k) {
  const value = get(d, k);
  if (value === null || value === undefined) return null;
  try {
    const pct = pyFloat(value);
    return Number.isFinite(pct) ? pct : null;
  } catch {
    return null;
  }
}

function optionalI(d, k) {
  if (!Object.hasOwn(d, k)) return null;
  const v = d[k];
  if (v === null || v === undefined) return null;
  try {
    return pyInt(v || 0);
  } catch {
    return null;
  }
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.*))?$/;

function validUtcDate(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 1 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function parseResetDate(payload) {
  const raw = payload.billingCycleEnd;
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    const date = new Date(Number(s));
    if (Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) return null;
    return date.toISOString().slice(0, 10);
  }
  const m = ISO_DATE.exec(s);
  if (!m || !validUtcDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null;
  if (m[4] !== undefined && Number.isNaN(Date.parse(s.replace(" ", "T")))) return null;
  // Python formats the parsed value in its own offset: the written date.
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function limitBar(pct, width = 30) {
  let filled = pyRound((pct / 100) * width);
  filled = Math.max(0, Math.min(width, filled));
  return "#".repeat(filled) + ".".repeat(width - filled);
}

function limitBucketLine(label, pct) {
  if (pct === null) return null;
  const left = Math.max(0, 100 - pct);
  return `${ljust(label, 16)}[${limitBar(pct)}] ${rjust(fixed(pct, 1), 6)}% used, ${rjust(fixed(left, 1), 6)}% left`;
}

function limitPlan(payload) {
  if (!isDict(payload) || !truthy(payload)) return null;
  const individual = payload.individualUsage;
  let plan = truthy(payload.planUsage)
    ? payload.planUsage
    : isDict(individual) ? individual.plan : null;
  if (!isDict(plan)) plan = {};
  const enabled = Object.hasOwn(payload, "enabled")
    ? payload.enabled
    : Object.hasOwn(plan, "enabled") ? plan.enabled : true;
  return truthy(enabled) ? plan : null;
}

function limitPercentages(plan) {
  return [optionalF(plan, "autoPercentUsed"), optionalF(plan, "apiPercentUsed")];
}

/** Return whether either reported cycle percentage is at or above threshold. */
export function warningReached(payload, threshold) {
  const plan = limitPlan(payload);
  return plan !== null && !truthy(payload.isUnlimited)
    && limitPercentages(plan).some((pct) => pct !== null && pct >= threshold);
}

/** Render available cycle percentages on one line, or null. */
export function renderShort(payload) {
  const plan = limitPlan(payload);
  if (plan === null) return null;
  if (truthy(payload.isUnlimited)) return "unlimited";
  const labels = ["composer", "other"];
  const parts = limitPercentages(plan)
    .map((pct, idx) => (pct === null ? null : `${labels[idx]} ${fixed(pct, 0)}%`))
    .filter((part) => part !== null);
  return parts.length ? parts.join(" · ") : null;
}

/** Render cycle-limit % bars and included-usage dollars, or null. */
export function renderLimits(payload) {
  const plan = limitPlan(payload);
  if (plan === null) return null;

  const isUnlimited = truthy(payload.isUnlimited);
  const [autoPct, apiPct] = limitPercentages(plan);

  let used = null;
  if (Object.hasOwn(plan, "totalSpend")) used = optionalI(plan, "totalSpend");
  if (used === null && Object.hasOwn(plan, "used")) used = optionalI(plan, "used");

  const limit = Object.hasOwn(plan, "limit") ? optionalI(plan, "limit") : null;

  let remaining = null;
  if (Object.hasOwn(plan, "remaining")) remaining = optionalI(plan, "remaining");
  if (remaining === null && limit !== null && used !== null) remaining = Math.max(0, limit - used);

  let moneyLine = null;
  if (limit !== null && limit > 0 && used !== null && remaining !== null) {
    moneyLine = `${ljust("Included usage", 16)}${money(used)} of ${money(limit)} used  (${money(remaining)} left)`;
  }

  if (!isUnlimited && autoPct === null && apiPct === null && !moneyLine) return null;

  const reset = parseResetDate(payload);

  const out = ["=".repeat(78)];
  out.push("CURSOR CYCLE LIMITS" + (reset ? `  |  resets ${reset}` : ""));
  out.push("=".repeat(78));

  if (isUnlimited) {
    out.push("Plan reports unlimited usage for this cycle.");
    if (moneyLine) out.push(moneyLine);
    return out.join("\n");
  }

  for (const [label, pct] of [["Composer / Auto", autoPct], ["Other models", apiPct]]) {
    const line = limitBucketLine(label, pct);
    if (line) out.push(line);
  }
  if (moneyLine) out.push(moneyLine);
  if (out.length <= 3) return null;
  return out.join("\n");
}
