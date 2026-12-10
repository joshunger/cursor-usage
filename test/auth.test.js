import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { CursorAPIError } from "../src/api.js";
import { authenticate, collectCandidates, cookieId, deps, jwtClaims, sources } from "../src/auth.js";
import {
  captureIO, COOKIE_NAME, makeJwt, SOURCE_NAMES, useLocalOnly, webCookie, writeCookies, writeStateDb,
} from "./helpers.js";

// Snapshot of the real source functions before any test stubs them.
const originalSources = { ...sources };
const ctx = useLocalOnly();

async function candidateCookies(opts) {
  const { candidates } = await collectCandidates(opts);
  return candidates.map((c) => c.cookie);
}

const set = (...items) => new Set(items);

test("cookieId strips connection prefix", () => {
  assert.equal(cookieId({ sub: "github|user_01ABC" }), "user_01ABC");
  assert.equal(cookieId({ sub: "user_01ABC" }), "user_01ABC");
  assert.equal(cookieId({}), null);
});

test("jwtClaims round trip", () => {
  const claims = jwtClaims(makeJwt({ sub: "github|user_01XYZ", type: "session" }));
  assert.equal(claims.type, "session");
  assert.equal(cookieId(claims), "user_01XYZ");
});

test("jwtClaims handles garbage", () => {
  assert.deepEqual(jwtClaims("not-a-jwt"), {});
  assert.deepEqual(jwtClaims(""), {});
  assert.deepEqual(jwtClaims(makeJwt(["not a claims object"])), {});
  assert.equal(cookieId({ sub: 42 }), null);
});

describe("keyring", () => {
  test("a keyring that hangs is skipped", async () => {
    deps.keyringLookup = () => new Promise(() => {});
    deps.keyringTimeout = 100;
    assert.equal(await originalSources.fromKeyring(), null);
  });

  test("a keyring answer is returned", async () => {
    deps.keyringLookup = () => "tok";
    assert.equal(await originalSources.fromKeyring(), "tok");
  });

  test("a missing keyring backend yields null", async () => {
    assert.equal(await originalSources.fromKeyring(), null);
  });
});

for (const [platform, relative] of [["linux", "xdg"], ["linux", ".config"], ["win32", "appdata"]]) {
  test(`cursor-agent login uses accessToken (${platform}, ${relative})`, async () => {
    deps.platform = () => platform;
    if (relative === ".config") delete process.env.XDG_CONFIG_HOME;
    const file = path.join(ctx.tmp, relative, "cursor", "auth.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const token = makeJwt({ sub: "github|agent", type: "session", exp: 2000 });
    fs.writeFileSync(file, JSON.stringify({ refreshToken: "unused-refresh", accessToken: token }));
    const { candidates } = await collectCandidates();
    assert.deepEqual(candidates.map((c) => c.cookie), [`agent::${token}`]);
    assert.equal(candidates[0].source, "cursor-agent login");
  });
}

describe("cursor-agent auth file", () => {
  let authFile;
  const setup = () => {
    deps.platform = () => "linux";
    authFile = path.join(ctx.tmp, "xdg", "cursor", "auth.json");
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
  };

  test("skips api-key tokens", async () => {
    setup();
    const token = makeJwt({ sub: "agent", type: "api_key_token", exp: 2000 });
    fs.writeFileSync(authFile, JSON.stringify({ accessToken: token, apiKey: "unused-key" }));
    const { candidates, statuses } = await collectCandidates();
    assert.deepEqual(candidates, []);
    assert.deepEqual(statuses.get("cursor-agent login"), set("api-key token"));
  });

  test("skips expired tokens", async () => {
    setup();
    fs.writeFileSync(authFile, JSON.stringify({ accessToken: makeJwt({ sub: "agent", type: "session", exp: 1000 }) }));
    const cookie = webCookie("keyring", 2000);
    sources.fromKeyring = async () => cookie;
    const { candidates, statuses } = await collectCandidates();
    assert.deepEqual(candidates.map((c) => c.cookie), [cookie]);
    assert.deepEqual(statuses.get("cursor-agent login"), set("expired 1970-01-01"));
  });

  for (const contents of [null, "{", "[]", '{"accessToken": 7}',
    JSON.stringify({ refreshToken: makeJwt({ sub: "unused" }) })]) {
    test(`tolerates missing or malformed file: ${contents}`, async () => {
      setup();
      if (contents !== null) fs.writeFileSync(authFile, contents);
      const cookie = webCookie("keyring", 2000);
      sources.fromKeyring = async () => cookie;
      assert.deepEqual(await candidateCookies(), [cookie]);
    });
  }
});

for (const [platform, relative] of [
  ["darwin", "Library/Application Support/Firefox/Profiles"],
  ["linux", ".mozilla/firefox"],
  ["linux", "snap/firefox/common/.mozilla/firefox"],
  ["win32", "appdata/Mozilla/Firefox/Profiles"],
]) {
  test(`Firefox profile location (${platform}, ${relative})`, () => {
    deps.platform = () => platform;
    const file = path.join(ctx.tmp, relative, "profile.default-release", "cookies.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    assert.deepEqual(originalSources.firefoxDbCandidates(), [file]);
  });
}

for (const host of ["cursor.com", ".cursor.com", "www.cursor.com"]) {
  test(`Firefox reads URL-encoded cookie (${host})`, async () => {
    const cookie = webCookie("browser", 2000);
    const newer = webCookie("unrelated", 3000);
    const file = path.join(ctx.tmp, "profile", "cookies.sqlite");
    writeCookies(file, [host, COOKIE_NAME, cookie.replace("::", "%3A%3A"), 0],
      ["other.cursor.com", COOKIE_NAME, newer, 3000],
      [host, "UnrelatedCookie", newer, 3000]);
    sources.firefoxDbCandidates = () => [file];
    const { candidates } = await collectCandidates();
    assert.deepEqual(candidates.map((c) => c.cookie), [cookie]);
    assert.equal(candidates[0].source, "Firefox");
  });
}

test("Firefox orders all candidates by JWT expiry", async () => {
  const [older, newer, expired] = ["old", "new", "expired"].map((n) => path.join(ctx.tmp, n, "cookies.sqlite"));
  const cookie = webCookie("latest", 3000);
  const olderCookie = webCookie("older", 2000);
  const second = webCookie("second", 2500);
  writeCookies(older, ["cursor.com", COOKIE_NAME, olderCookie, 4000]);
  writeCookies(newer, ["cursor.com", COOKIE_NAME, cookie, 0], [".cursor.com", COOKIE_NAME, second, 5000]);
  writeCookies(expired, ["cursor.com", COOKIE_NAME, webCookie("expired", 999), 6000]);
  sources.firefoxDbCandidates = () => [expired, newer, older];
  const { candidates, statuses } = await collectCandidates();
  assert.deepEqual(candidates.map((c) => c.cookie), [cookie, second, olderCookie]);
  assert.deepEqual(statuses.get("Firefox"), set("expired 1970-01-01"));
});

for (const [exp, reason] of [[999, "expired 1970-01-01"], [1060, "expired 1970-01-01"],
  [null, "undecodable"], ["5000", "undecodable"]]) {
  test(`Firefox skips expired or invalid JWT expiry (${exp})`, async () => {
    const file = path.join(ctx.tmp, "profile", "cookies.sqlite");
    writeCookies(file, ["cursor.com", COOKIE_NAME, webCookie("unusable", exp), 6000]);
    sources.firefoxDbCandidates = () => [file];
    const { candidates, statuses } = await collectCandidates();
    assert.deepEqual(candidates, []);
    assert.deepEqual(statuses.get("Firefox"), set(reason));
  });
}

test("Firefox reads a locked WAL and removes the snapshot", async () => {
  const snapshots = path.join(ctx.tmp, "snapshots");
  fs.mkdirSync(snapshots);
  deps.tmpdir = () => snapshots;
  const file = path.join(ctx.tmp, "cookies.sqlite");
  const cookie = webCookie("committed", 2000);
  sources.firefoxDbCandidates = () => [file];
  const writer = new DatabaseSync(file);
  try {
    assert.equal(writer.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer.exec("CREATE TABLE moz_cookies (host TEXT, name TEXT, value TEXT, expiry INTEGER)");
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    writer.prepare("INSERT INTO moz_cookies VALUES (?, ?, ?, 0)").run("cursor.com", COOKIE_NAME, cookie);
    writer.exec("BEGIN EXCLUSIVE");
    writer.prepare("INSERT INTO moz_cookies VALUES (?, ?, ?, 0)")
      .run("cursor.com", COOKIE_NAME, webCookie("uncommitted", 3000));
    assert.deepEqual(await candidateCookies(), [cookie]);
  } finally {
    writer.close();
  }
  assert.deepEqual(fs.readdirSync(snapshots), []);
});

test("Firefox tolerates missing and unreadable databases", async () => {
  const missing = path.join(ctx.tmp, "missing", "cookies.sqlite");
  const broken = path.join(ctx.tmp, "broken", "cookies.sqlite");
  const good = path.join(ctx.tmp, "good", "cookies.sqlite");
  fs.mkdirSync(path.dirname(broken));
  fs.writeFileSync(broken, "not a database");
  const cookie = webCookie("browser", 2000);
  writeCookies(good, ["cursor.com", COOKIE_NAME, cookie, 0]);
  sources.firefoxDbCandidates = () => [missing, broken, good];
  assert.deepEqual(await candidateCookies(), [cookie]);
});

for (const [platform, relative] of [["darwin", ".config/cursor-usage/session"],
  ["win32", "appdata/cursor-usage/session"]]) {
  test(`default session file (${platform})`, async () => {
    delete process.env.CURSOR_USAGE_SESSION_FILE;
    deps.platform = () => platform;
    const file = path.join(ctx.tmp, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const cookie = webCookie("file", 2000);
    fs.writeFileSync(file, cookie, { mode: 0o600 });
    assert.deepEqual(await candidateCookies(), [cookie]);
  });
}

for (const form of ["jwt", "cookie", "encoded"]) {
  test(`session file accepts token form ${form}`, async () => {
    const file = path.join(ctx.tmp, "private-session");
    const cookie = webCookie("file", 2000);
    const value = { jwt: cookie.split("::")[1], cookie, encoded: cookie.replace("::", "%3A%3A") }[form];
    fs.writeFileSync(file, "  " + value + "\n", { mode: 0o600 });
    process.env.CURSOR_USAGE_SESSION_FILE = file;
    const { candidates } = await collectCandidates();
    assert.deepEqual(candidates.map((c) => c.cookie), [cookie]);
    assert.equal(candidates[0].source, "session file");
  });
}

for (const mode of [0o640, 0o604]) {
  test(`session file refuses group or world readable file (${mode.toString(8)})`,
    { skip: process.platform === "win32" }, async () => {
      const file = path.join(ctx.tmp, "session");
      fs.writeFileSync(file, webCookie("file", 2000));
      fs.chmodSync(file, mode);
      process.env.CURSOR_USAGE_SESSION_FILE = file;
      const cookie = webCookie("keychain", 2000);
      sources.fromMacosKeychain = () => cookie;
      const io = captureIO();
      const log = (msg) => io.stderr.write(`credentials: ${msg}\n`);
      assert.deepEqual(await candidateCookies({ log }), [cookie]);
      assert.equal(io.out, "");
      assert.equal(io.err, "credentials: session file skipped (readable by group or others)\n");
    });
}

for (const encrypted of ["cursor:synthetic+/=", "cursor::synthetic+/="]) {
  test(`encrypted state DB records reason (${encrypted})`, async () => {
    const file = path.join(ctx.tmp, "state.vscdb");
    writeStateDb(file, encrypted);
    sources.stateDbCandidates = () => [file];
    process.env.CURSOR_SESSION_TOKEN = makeJwt({ type: "api_key_token" });
    const { candidates, statuses } = await collectCandidates();
    assert.deepEqual(candidates, []);
    assert.deepEqual([...statuses.keys()], SOURCE_NAMES);
    assert.deepEqual(statuses.get("$CURSOR_SESSION_TOKEN"), set("api-key token"));
    assert.deepEqual(statuses.get("Cursor state DB"), set("encrypted"));
  });
}

test("encrypted state DB allows the next state DB", async () => {
  const encrypted = path.join(ctx.tmp, "encrypted.vscdb");
  const readable = path.join(ctx.tmp, "readable.vscdb");
  const cookie = webCookie("desktop", 2000);
  writeStateDb(encrypted, "cursor:synthetic+/=");
  writeStateDb(readable, cookie.split("::")[1]);
  sources.stateDbCandidates = () => [encrypted, readable];
  assert.deepEqual(await candidateCookies(), [cookie]);
});

test("all sources are collected and ordered by tier then expiry", async () => {
  const values = [2000, 3000, 4000, 5000, 4000, 6000, 7000].map((exp, i) => webCookie(`source-${i}`, exp));
  const calls = [];
  const source = (index) => {
    calls.push(SOURCE_NAMES[index]);
    return values[index];
  };
  sources.fromEnv = () => source(0);
  sources.fromSessionFile = () => source(1);
  sources.fromMacosKeychain = () => source(2);
  sources.fromCursorAgentLogin = () => source(3);
  sources.fromKeyring = async () => source(4);
  sources.fromFirefox = () => [source(5)];
  sources.fromStateDb = () => [source(6)];
  assert.deepEqual(await candidateCookies(), [1, 0, 3, 2, 4, 5, 6].map((i) => values[i]));
  assert.deepEqual(calls, SOURCE_NAMES);
});

function fakeDashboard(accepted) {
  deps.Client = class FakeClient {
    constructor(cookie) {
      this.cookie = cookie;
    }

    async me() {
      if (accepted.has(this.cookie)) return { id: this.cookie.split("::")[0] };
      throw new CursorAPIError(401, "https://cursor.com/api/auth/me");
    }
  };
}

test("the slow keyring is not asked when a fast source works", async () => {
  const cookie = webCookie("keychain", 5000);
  sources.fromMacosKeychain = () => cookie;
  const calls = [];
  sources.fromKeyring = async () => calls.push(1);
  fakeDashboard(new Set([cookie]));
  const { client, identity } = await authenticate();
  assert.equal(client.cookie, cookie);
  assert.deepEqual(identity, { id: "keychain" });
  assert.deepEqual(calls, []);
});

test("the slow keyring is asked after every fast source fails", async () => {
  const rejected = webCookie("keychain", 5000);
  const accepted = webCookie("keyring", 4000);
  sources.fromMacosKeychain = () => rejected;
  sources.fromKeyring = async () => accepted;
  fakeDashboard(new Set([accepted]));
  const { client } = await authenticate();
  assert.equal(client.cookie, accepted);
});
