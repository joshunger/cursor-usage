// Command-line entry point for cursor-usage.

import { authenticate, SessionNotFound } from "./auth.js";
import { isDict, jsonDumps, pyInt } from "./pyfmt.js";
import { renderByDay, renderLimits, renderShort, renderSummary, warningReached, writeCsv } from "./report.js";
import { VERSION } from "./version.js";

const PROG = "cursor-usage";

const USAGE = `usage: ${PROG} [-h] [--by-day] [--csv FILE] [--json] [--limits-json] [--warn [N]]
                    [--format {plain,json,short}] [--start YYYY-MM-DD]
                    [--end YYYY-MM-DD] [--days N] [--month YYYY-MM]
                    [--page-size PAGE_SIZE] [-v] [-V]`;

const HELP = `${USAGE}

Show Cursor (cursor.com) usage, spend and per-event logs for the locally
signed-in account.

options:
  -h, --help            show this help message and exit
  --by-day              break usage down by calendar day (fetches per-event
                        data)
  --csv FILE            write the per-event log to FILE as CSV
  --json                print the raw aggregated-usage JSON (alias for
                        --format json)
  --limits-json         print the raw cycle-limits JSON and exit
  --warn [N]            exit 1 when either cycle limit is at or above N%
                        (default 70)
  --format {plain,json,short}
                        output format (default: plain)
  --page-size PAGE_SIZE
                        events per API page when paginating (default: 1000)
  -v, --verbose         log the credential source, expiry, and rejections to
                        stderr
  -V, --version         show program's version number and exit

time window (default: current billing month):
  --start YYYY-MM-DD    window start (inclusive)
  --end YYYY-MM-DD      window end (inclusive)
  --days N              last N days
  --month YYYY-MM       a specific calendar month
`;

class ArgumentError extends Error {}

const DAY_MS = 86_400_000;

function parseIntArg(s) {
  try {
    return pyInt(s);
  } catch {
    throw new ArgumentError(`invalid int value: '${s}'`);
  }
}

function validDate(y, m, d) {
  if (y < 1 || y > 9999) return false;
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function utcMs(y, m, d) {
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getTime();
}

function parseDate(s) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!m || !validDate(+m[1], +m[2], +m[3])) throw new ArgumentError("expected a date as YYYY-MM-DD");
  return utcMs(+m[1], +m[2], +m[3]);
}

function parseMonth(s) {
  const parts = s.split("-");
  try {
    if (parts.length !== 2) throw new Error();
    const [y, m] = parts.map((part) => pyInt(part));
    if (!validDate(y, m, 1)) throw new Error();
    return utcMs(y, m, 1);
  } catch {
    throw new ArgumentError("expected a month as YYYY-MM");
  }
}

// [flags, dest, kind, extra]
const OPTIONS = [
  [["-h", "--help"], "help", "flag"],
  [["--by-day"], "byDay", "flag"],
  [["--csv"], "csv", "value", { metavar: "FILE" }],
  [["--json"], "format", "const", { value: "json" }],
  [["--limits-json"], "limitsJson", "flag"],
  [["--warn"], "warn", "optional", { metavar: "N", type: parseIntArg, constValue: 70 }],
  [["--format"], "format", "value", { choices: ["plain", "json", "short"] }],
  [["--start"], "start", "value", { metavar: "YYYY-MM-DD", type: parseDate }],
  [["--end"], "end", "value", { metavar: "YYYY-MM-DD", type: parseDate }],
  [["--days"], "days", "value", { metavar: "N", type: parseIntArg }],
  [["--month"], "month", "value", { metavar: "YYYY-MM", type: parseMonth }],
  [["--page-size"], "pageSize", "value", { metavar: "PAGE_SIZE", type: parseIntArg }],
  [["-v", "--verbose"], "verbose", "flag"],
  [["-V", "--version"], "version", "flag"],
];

const looksLikeOption = (s) => s.startsWith("-") && s !== "-" && !/^-\d+$|^-\d*\.\d+$/.test(s);

/** Parse argv the way the original's argparse parser did. */
export function parseArgs(argv) {
  const args = {
    help: false, byDay: false, csv: null, limitsJson: false, warn: null, format: "plain",
    start: null, end: null, days: null, month: null, pageSize: 1000, verbose: false, version: false,
  };
  const unrecognized = [];
  for (let idx = 0; idx < argv.length; idx++) {
    const token = argv[idx];
    if (token === "--") {
      unrecognized.push(...argv.slice(idx + 1));
      break;
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    let spec = OPTIONS.find(([flags]) => flags.includes(flag));
    if (!spec && flag.startsWith("--") && flag.length > 2) {
      // argparse accepts unambiguous prefixes of long options.
      const matches = OPTIONS.flatMap((option) =>
        option[0].filter((f) => f.startsWith("--") && f.startsWith(flag)).map((f) => [f, option]));
      if (matches.length > 1) {
        throw new ArgumentError(`ambiguous option: ${flag} could match ${matches.map(([f]) => f).join(", ")}`);
      }
      spec = matches[0]?.[1];
    }
    if (!spec) {
      unrecognized.push(token);
      continue;
    }
    const [flags, dest, kind, extra = {}] = spec;
    const name = flags.join("/");
    const convert = (raw) => {
      if (extra.choices && !extra.choices.includes(raw)) {
        const choices = extra.choices.map((c) => `'${c}'`).join(", ");
        throw new ArgumentError(`argument ${name}: invalid choice: '${raw}' (choose from ${choices})`);
      }
      try {
        return extra.type ? extra.type(raw) : raw;
      } catch (err) {
        if (err instanceof ArgumentError) throw new ArgumentError(`argument ${name}: ${err.message}`);
        throw err;
      }
    };
    if (kind === "flag" || kind === "const") {
      if (inline !== undefined) throw new ArgumentError(`argument ${name}: ignored explicit argument '${inline}'`);
      args[dest] = kind === "flag" ? true : extra.value;
      if (dest === "help" || dest === "version") return args;
    } else if (kind === "value") {
      let raw = inline;
      if (raw === undefined) {
        if (idx + 1 >= argv.length || looksLikeOption(argv[idx + 1])) {
          throw new ArgumentError(`argument ${name}: expected one argument`);
        }
        raw = argv[++idx];
      }
      args[dest] = convert(raw);
    } else if (kind === "optional") {
      let raw = inline;
      if (raw === undefined && idx + 1 < argv.length && !looksLikeOption(argv[idx + 1])) raw = argv[++idx];
      args[dest] = raw === undefined ? extra.constValue : convert(raw);
    }
  }
  if (unrecognized.length) throw new ArgumentError(`unrecognized arguments: ${unrecognized.join(" ")}`);
  return args;
}

function ymd(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Parse the billing start like Python's ``datetime.fromisoformat``. */
function parseIsoStart(som) {
  if (typeof som !== "string") throw new Error();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}(?::\d{2}(?::\d{2}(?:[.,]\d{1,6})?)?)?)(Z|[+-]\d{2}:?\d{2}(?::?\d{2}(?:\.\d+)?)?)?)?$/.exec(som);
  if (!m || !validDate(+m[1], +m[2], +m[3])) throw new Error();
  let iso = `${m[1]}-${m[2]}-${m[3]}T`;
  const time = (m[4] ?? "00").replace(",", ".");
  iso += time.length === 2 ? `${time}:00` : time;
  if (m[5]) iso += m[5] === "Z" ? "Z" : m[5].slice(0, 3) + ":" + m[5].replace(":", "").slice(3, 5);
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error();
  // strftime formats in the value's own offset, so the written date is the label.
  return { ms, label: `${m[1]}-${m[2]}-${m[3]}` };
}

/** Return [startMs, endMs, startLabel, endLabel]. */
async function resolveWindow(args, client, userId) {
  const now = Date.now();
  let end = args.end !== null ? args.end + DAY_MS : now;
  let start;
  let startLabel;
  if (args.start !== null) {
    start = args.start;
  } else if (args.days) {
    start = now - args.days * DAY_MS;
  } else if (args.month !== null) {
    start = args.month;
    const s = new Date(start);
    const n = new Date(now);
    const [y, mo] = [s.getUTCFullYear(), s.getUTCMonth()];
    if (args.end === null && (y < n.getUTCFullYear() || (y === n.getUTCFullYear() && mo < n.getUTCMonth()))) {
      end = Math.min(now, utcMs(y + (mo === 11 ? 1 : 0), ((mo + 1) % 12) + 1, 1));
    }
  } else {
    // default: current billing month, per /api/usage startOfMonth
    const usage = await client.usage(userId);
    const som = isDict(usage) ? usage.startOfMonth : undefined;
    if (som) {
      try {
        ({ ms: start, label: startLabel } = parseIsoStart(som));
      } catch {
        throw new Error("invalid billing window start from Cursor");
      }
    } else {
      const n = new Date(now);
      start = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1);
    }
  }
  return [Math.trunc(start), Math.trunc(end), startLabel ?? ymd(start), ymd(end)];
}

/** Return the cycle-limits payload; primary endpoint first, then fallback. */
async function fetchLimits(client, usable = (payload) => Object.keys(payload).length > 0) {
  let lastErr = null;
  for (const fn of [() => client.currentPeriodUsage(), () => client.usageSummary()]) {
    try {
      const payload = await fn();
      if (isDict(payload) && usable(payload)) return payload;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr !== null) throw lastErr;
  throw new Error("cycle limits are unavailable");
}

async function reportEvents(args, client, userId, startMs, endMs, meta, io) {
  let progressStarted = false;
  const progress = (fetched, total) => {
    if (total) {
      io.stderr.write(`\r[events] ${fetched}/${total}`);
      progressStarted = true;
    }
  };
  let events;
  try {
    ({ events } = await client.allEvents(userId, startMs, endMs, { pageSize: args.pageSize, progress }));
  } finally {
    if (progressStarted) io.stderr.write("\n");
  }
  if (args.byDay) io.stdout.write("\n" + renderByDay(events, meta) + "\n");
  if (args.csv) {
    const count = writeCsv(events, args.csv);
    io.stdout.write(`\nWrote ${count} events to ${args.csv}\n`);
  }
}

/** Run the CLI and return its exit code. */
export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const print = (s = "") => io.stdout.write(s + "\n");
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof ArgumentError)) throw err;
    io.stderr.write(`${USAGE}\n${PROG}: error: ${err.message}\n`);
    return 2;
  }
  if (args.help) {
    io.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    print(`${PROG} ${VERSION}`);
    return 0;
  }

  try {
    const { client, identity: me } = await authenticate({ verbose: args.verbose, stderr: io.stderr });
    let limits = null;
    let limitError = null;
    const warn = args.warn !== null;
    const usableShort = (payload) => Boolean(renderShort(payload));
    if (args.limitsJson) {
      limits = await fetchLimits(client, warn ? usableShort : undefined);
      print(jsonDumps(limits));
    } else if (args.format === "short") {
      limits = await fetchLimits(client, usableShort);
      print(renderShort(limits));
    } else {
      const userId = me.id;
      const [startMs, endMs, startLabel, endLabel] = await resolveWindow(args, client, userId);
      const meta = { email: me.email ?? "unknown", start: startLabel, end: endLabel };
      const agg = await client.aggregatedUsage(userId, startMs, endMs);

      if (args.format === "json") {
        print(jsonDumps(agg));
      } else {
        print(renderSummary(agg, meta));
        try {
          limits = await fetchLimits(client, warn ? usableShort : (payload) => Boolean(renderLimits(payload)));
        } catch (err) {
          limitError = err;
        }
        const section = renderLimits(limits);
        if (section) {
          print();
          print(section);
        } else if (args.verbose && !warn) {
          io.stderr.write(`limits: unavailable (${limitError?.message ?? "None"})\n`);
        }

        // The daily view and CSV share one paginated event fetch.
        if (args.byDay || args.csv) await reportEvents(args, client, userId, startMs, endMs, meta, io);
      }
    }

    if (warn) {
      if (limitError !== null) throw limitError;
      if (limits === null) limits = await fetchLimits(client, usableShort);
      return warningReached(limits, args.warn) ? 1 : 0;
    }
  } catch (err) {
    if (err instanceof SessionNotFound) {
      io.stderr.write(`${PROG}: ${err.message}\n`);
      return 2;
    }
    io.stderr.write(`${PROG}: ${String(err?.message ?? err).split(/\r?\n|\r/).join(" ")}\n`);
    return 1;
  }
  return 0;
}
