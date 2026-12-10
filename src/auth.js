// Cross-platform resolution of the Cursor web session token.
//
// Why this exists
// ---------------
// A personal Cursor API key (`crsr_...`) only reaches the Agent API
// (`api.cursor.com/v1/*`). It CANNOT read usage/spend -- those endpoints reject
// it with "Invalid Team API Key". The data the web dashboard shows comes from
// `cursor.com/api/*` and is gated by a WorkOS *session* cookie
// (`WorkosCursorSessionToken`), not the API key.
//
// We collect sessions from local sources and try each distinct JWT in priority
// order against the dashboard identity endpoint.
//
// The dashboard cookie value is `<workos_sub>::<jwt>`; `sub` is the `sub`
// claim of the JWT, so we can derive the whole cookie from just the token.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { CursorAPIError, CursorClient } from "./api.js";
import { isDict, strip, unquote } from "./pyfmt.js";

export const KEYCHAIN_SERVICE = "cursor-access-token";
export const KEYCHAIN_ACCOUNT = "cursor-user";
export const EXPIRY_MARGIN = 60; // seconds
const JWT_FORMAT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const COOKIE_ID_FORMAT = /^[A-Za-z0-9_-]+$/;

export class SessionNotFound extends Error {
  constructor(message) {
    super(message);
    this.name = "SessionNotFound";
  }
}

/** Environment seams; tests replace these. */
export const deps = {
  now: () => Date.now() / 1000,
  platform: () => process.platform,
  home: () => os.homedir(),
  tmpdir: () => os.tmpdir(),
  Client: CursorClient,
  keyringTimeout: 5000, // ms
  keyringLookup: keyringLookupInWorker,
};

/** Decode a JWT payload to an object, or `{}` if it can't be parsed. */
export function jwtClaims(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return {};
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isDict(claims) ? claims : {};
  } catch {
    return {};
  }
}

/**
 * Return the cookie id from a token's `sub` claim, or null.
 *
 * WorkOS subjects look like `<connection>|<user_id>` (e.g. `github|user_01ABC...`).
 * The dashboard cookie wants the bare `user_...` part (what `/api/auth/me`
 * reports as `sub`), so strip any connection prefix before the last `|`.
 */
export function cookieId(claims) {
  const sub = claims.sub;
  return typeof sub === "string" ? sub.split("|").at(-1) : null;
}

function expandUser(p) {
  return p === "~" || p.startsWith("~/") ? path.join(deps.home(), p.slice(1)) : p;
}

const isWindows = () => deps.platform().startsWith("win");

function fromEnv() {
  return process.env.CURSOR_SESSION_TOKEN ?? null;
}

export function sessionFilePath() {
  const override = process.env.CURSOR_USAGE_SESSION_FILE;
  if (override) return expandUser(override);
  const base = isWindows()
    ? process.env.APPDATA || path.join(deps.home(), "AppData", "Roaming")
    : path.join(deps.home(), ".config");
  return path.join(base, "cursor-usage", "session");
}

function fromSessionFile(log) {
  let fd;
  try {
    // Open without blocking on a FIFO and check the actual file before reading.
    fd = fs.openSync(sessionFilePath(), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (process.platform !== "win32" && (st.mode & 0o044)) {
      log("session file skipped (readable by group or others)");
      return null;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function fromMacosKeychain() {
  if (deps.platform() !== "darwin") return null;
  try {
    const out = spawnSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return (out.stdout ?? "").trim() || null;
  } catch {
    return null;
  }
}

function fromCursorAgentLogin() {
  let base;
  const platform = deps.platform();
  if (platform.startsWith("linux")) {
    base = process.env.XDG_CONFIG_HOME || path.join(deps.home(), ".config");
  } else if (platform.startsWith("win")) {
    base = process.env.APPDATA;
    if (!base) return null;
  } else {
    return null;
  }
  let login;
  try {
    login = JSON.parse(fs.readFileSync(path.join(base, "cursor", "auth.json"), "utf8"));
  } catch {
    return null;
  }
  return isDict(login) ? (login.accessToken ?? null) : null;
}

function keyringLookupInWorker(service, account) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL("./keyring-worker.js", import.meta.url), {
        workerData: { service, account },
        stdout: true,
        stderr: true,
      });
    } catch {
      resolve(null);
      return;
    }
    worker.unref();
    worker.once("message", (value) => {
      resolve(value);
      worker.terminate().catch(() => {});
    });
    worker.once("error", () => resolve(null));
    worker.once("exit", () => resolve(null));
  });
}

async function fromKeyring() {
  // A locked Linux Secret Service keyring blocks forever on an unlock prompt
  // nobody answers (SSH, cron, a desktop nobody is watching). Ask from a
  // worker thread and give up after keyringTimeout so the other sources are tried.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), deps.keyringTimeout);
  });
  try {
    const lookup = Promise.resolve()
      .then(() => deps.keyringLookup(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT))
      .catch(() => null);
    return (await Promise.race([lookup, timeout])) ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/** Return possible Cursor IDE `state.vscdb` paths for the current OS. */
function stateDbCandidates() {
  const home = deps.home();
  const platform = deps.platform();
  let base;
  if (platform === "darwin") base = path.join(home, "Library", "Application Support");
  else if (platform.startsWith("win")) base = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  else base = process.env.XDG_CONFIG_HOME || path.join(home, ".config"); // linux / other unix
  return ["Cursor", "Cursor Nightly"].map((app) =>
    path.join(base, app, "User", "globalStorage", "state.vscdb"));
}

function queryAll(file, sql, params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function fromStateDb() {
  const values = [];
  for (const file of sources.stateDbCandidates()) {
    let rows;
    try {
      rows = queryAll(path.resolve(file), "SELECT value FROM ItemTable WHERE key = ?", ["cursorAuth/accessToken"]);
    } catch {
      continue;
    }
    let value = rows[0]?.value;
    if (!value) continue;
    if (value instanceof Uint8Array) value = Buffer.from(value).toString("utf8");
    if (typeof value === "string") values.push(strip(value.trim(), '"'));
  }
  return values;
}

function firefoxDbCandidates() {
  const home = deps.home();
  const platform = deps.platform();
  let roots;
  if (platform === "darwin") {
    roots = [path.join(home, "Library", "Application Support", "Firefox", "Profiles")];
  } else if (platform.startsWith("win")) {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    roots = [path.join(appdata, "Mozilla", "Firefox", "Profiles")];
  } else {
    roots = [path.join(home, ".mozilla", "firefox"),
      path.join(home, "snap", "firefox", "common", ".mozilla", "firefox")];
  }
  const found = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = path.join(root, entry, "cookies.sqlite");
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  }
  return found;
}

function firefoxCookieRows(file) {
  // Firefox may have the DB open and recent cookies may live in the WAL.
  // Keep the copy in a private temporary directory and close it before cleanup.
  const directory = fs.mkdtempSync(path.join(deps.tmpdir(), "cursor-usage-"));
  try {
    const snapshot = path.join(directory, path.basename(file));
    fs.copyFileSync(file, snapshot);
    try {
      fs.copyFileSync(file + "-wal", snapshot + "-wal");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    return queryAll(
      snapshot,
      "SELECT value FROM moz_cookies WHERE name = ? AND host IN (?, ?, ?)",
      ["WorkosCursorSessionToken", "cursor.com", ".cursor.com", "www.cursor.com"],
    ).map((row) => row.value);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function fromFirefox() {
  const values = [];
  for (const file of sources.firefoxDbCandidates()) {
    try {
      values.push(...firefoxCookieRows(file));
    } catch {
      continue;
    }
  }
  return values;
}

/** Credential sources; tests replace these. */
export const sources = {
  fromEnv,
  fromSessionFile,
  fromMacosKeychain,
  fromCursorAgentLogin,
  fromKeyring,
  fromFirefox,
  fromStateDb,
  stateDbCandidates,
  firefoxDbCandidates,
};

// The optional keyring can take keyringTimeout to answer, so authenticate()
// asks it only after every fast source has failed.
// which: "all", "fast" (everything but the keyring) or "slow".
async function sessionSources(log, which) {
  const fast = which === "all" || which === "fast";
  const slow = which === "all" || which === "slow";
  const out = [];
  if (fast) {
    out.push([0, "$CURSOR_SESSION_TOKEN", [sources.fromEnv()]]);
    out.push([0, "session file", [sources.fromSessionFile(log)]]);
    out.push([1, "macOS keychain", [sources.fromMacosKeychain()]]);
    out.push([1, "cursor-agent login", [sources.fromCursorAgentLogin()]]);
  }
  if (slow) out.push([1, "OS keyring", [await sources.fromKeyring()]]);
  if (fast) {
    out.push([2, "Firefox", [...sources.fromFirefox()]]);
    out.push([3, "Cursor state DB", [...sources.fromStateDb()]]);
  }
  return out;
}

function utcDate(exp) {
  const date = new Date(exp * 1000);
  const year = date.getUTCFullYear();
  if (Number.isNaN(date.getTime()) || year < 1 || year > 9999) return null;
  return date.toISOString().slice(0, 10);
}

/** Return `[candidate, null]` or `[null, reason]`. */
export function parseCandidate(source, value, cutoff) {
  if (typeof value !== "string") return [null, "undecodable"];
  value = unquote(value.trim());
  if (value.startsWith("cursor") && value.includes(":") && !value.includes(".")) {
    return [null, "encrypted"];
  }
  const at = value.indexOf("::");
  const delimiter = at !== -1;
  let cid = delimiter ? value.slice(0, at) : value;
  const token = delimiter ? value.slice(at + 2) : value;
  const claims = JWT_FORMAT.test(token) ? jwtClaims(token) : {};
  if (claims.type === "api_key_token") return [null, "api-key token"];
  if (!delimiter) cid = cookieId(claims);
  if (!Object.keys(claims).length || !cid || !COOKIE_ID_FORMAT.test(cid)) {
    return [null, "undecodable"];
  }

  const exp = Object.hasOwn(claims, "exp") ? claims.exp : null;
  let expiryDate = null;
  if (Object.hasOwn(claims, "exp") || source === "Firefox") {
    if (typeof exp !== "number") return [null, "undecodable"];
    expiryDate = utcDate(exp);
    if (expiryDate === null) return [null, "undecodable"];
    if (exp <= cutoff) return [null, `expired ${expiryDate}`];
  }
  return [{ source, cookie: `${cid}::${token}`, exp, expiryDate }, null];
}

export async function collectCandidates({ log = () => {}, which = "all" } = {}) {
  const all = await sessionSources(log, which);
  const cutoff = deps.now() + EXPIRY_MARGIN;
  const ranked = [];
  const statuses = new Map();
  for (const [tier, name, values] of all) {
    statuses.set(name, new Set());
    for (const value of values) {
      if (value === null || value === undefined || (typeof value === "string" && !value.trim())) continue;
      const [candidate, reason] = parseCandidate(name, value, cutoff);
      if (candidate === null) statuses.get(name).add(reason);
      else ranked.push({ tier, candidate });
    }
  }
  const key = ({ candidate }) => (candidate.exp === null ? Infinity : -candidate.exp);
  ranked.sort((a, b) => a.tier - b.tier || key(a) - key(b) || 0);
  return { candidates: ranked.map((entry) => entry.candidate), statuses };
}

/** Yield the fast candidates, then (only if none was accepted) the slow ones. */
async function* withSlowSources(candidates, statuses, log) {
  yield* candidates;
  const slow = await collectCandidates({ log, which: "slow" });
  for (const [name, reasons] of slow.statuses) statuses.set(name, reasons);
  yield* slow.candidates;
}

function makeLog(verbose, stderr) {
  return verbose ? (msg) => stderr.write(`credentials: ${msg}\n`) : () => {};
}

/** Return a dashboard client and the identity from its first accepted session. */
export async function authenticate({ verbose = false, stderr = process.stderr } = {}) {
  const log = makeLog(verbose, stderr);
  const fast = await collectCandidates({ log, which: "fast" });
  // Keep the report in source order, with the keyring in its usual place.
  const statuses = new Map();
  for (const [name, reasons] of fast.statuses) {
    if (name === "Firefox") statuses.set("OS keyring", new Set());
    statuses.set(name, reasons);
  }
  const rejected = new Set();
  for await (const candidate of withSlowSources(fast.candidates, statuses, log)) {
    const { source } = candidate;
    const token = candidate.cookie.slice(candidate.cookie.indexOf("::") + 2);
    if (!rejected.has(token)) {
      if (candidate.exp !== null && candidate.exp <= deps.now() + EXPIRY_MARGIN) {
        statuses.get(source).add(`expired ${candidate.expiryDate}`);
        continue;
      }
      const client = new deps.Client(candidate.cookie);
      let reason;
      try {
        const identity = await client.me();
        if (isDict(identity) && identity.id) {
          log(`${source} (expiry: ${candidate.expiryDate ?? "unknown"})`);
          return { client, identity };
        }
        reason = "auth/me returned no id";
      } catch (err) {
        if (!(err instanceof CursorAPIError) || (err.status !== 401 && err.status !== 403)) throw err;
        reason = `HTTP ${err.status}`;
      }
      rejected.add(token);
      log(`${source} rejected by cursor.com (${reason})`);
    }
    statuses.get(source).add("rejected by cursor.com");
  }

  const lines = ["no usable Cursor session"];
  for (const [name, reasons] of statuses) {
    lines.push(`  ${name}: ${[...reasons].sort().join(", ") || "not found"}`);
  }
  lines.push("run `cursor-agent login`");
  throw new SessionNotFound(lines.join("\n"));
}
