import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "node:test";

import { deps, sources } from "../src/auth.js";

export const SOURCE_NAMES = ["$CURSOR_SESSION_TOKEN", "session file", "macOS keychain",
  "cursor-agent login", "OS keyring", "Firefox", "Cursor state DB"];
export const COOKIE_NAME = "WorkosCursorSessionToken";
const COOKIE_TABLE = "CREATE TABLE moz_cookies (host TEXT, name TEXT, value TEXT, expiry INTEGER)";

export function makeJwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

export function webCookie(user, exp) {
  return `${user}::${makeJwt({ sub: user, type: "web", exp })}`;
}

export function writeCookies(file, ...rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(COOKIE_TABLE);
  const insert = db.prepare("INSERT INTO moz_cookies VALUES (?, ?, ?, ?)");
  for (const row of rows) insert.run(...row);
  db.close();
}

export function writeStateDb(file, token) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE ItemTable (key TEXT, value TEXT)");
  db.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("cursorAuth/accessToken", token);
  db.close();
}

export function captureIO() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    get out() { return out.join(""); },
    get err() { return err.join(""); },
  };
}

const ENV_KEYS = ["CURSOR_SESSION_TOKEN", "CURSOR_USAGE_SESSION_FILE", "XDG_CONFIG_HOME", "APPDATA"];

/**
 * Register hooks that isolate each test from real credentials: a fresh temp
 * dir as home, no keychain/keyring/browser/IDE sources, and a fixed clock.
 * Returns an object whose `tmp` is the current test's temp dir.
 */
export function useLocalOnly() {
  const ctx = { tmp: null };
  let saved;
  beforeEach(() => {
    saved = {
      deps: { ...deps },
      sources: { ...sources },
      env: Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])),
      fetch: globalThis.fetch,
    };
    ctx.tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-usage-test-")));
    delete process.env.CURSOR_SESSION_TOKEN;
    process.env.CURSOR_USAGE_SESSION_FILE = path.join(ctx.tmp, "missing-session");
    process.env.XDG_CONFIG_HOME = path.join(ctx.tmp, "xdg");
    process.env.APPDATA = path.join(ctx.tmp, "appdata");
    deps.home = () => ctx.tmp;
    deps.now = () => 1000;
    sources.fromMacosKeychain = () => null;
    sources.fromKeyring = async () => null;
    sources.stateDbCandidates = () => [];
    sources.firefoxDbCandidates = () => [];
    globalThis.fetch = () => {
      throw new Error("unexpected HTTP request");
    };
  });
  afterEach(() => {
    Object.assign(deps, saved.deps);
    Object.assign(sources, saved.sources);
    for (const [k, v] of Object.entries(saved.env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    globalThis.fetch = saved.fetch;
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  });
  return ctx;
}
