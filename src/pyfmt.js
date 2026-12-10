// Small helpers that reproduce the Python original's number handling and
// formatting, so output stays byte-for-byte compatible with it.

const INT_RE = /^\s*[+-]?\d+(?:_\d+)*\s*$/;
const FLOAT_RE = /^\s*[+-]?(?:(?:\d+(?:_\d+)*)?\.?\d+(?:_\d+)*|\d+(?:_\d+)*\.)(?:[eE][+-]?\d+(?:_\d+)*)?\s*$/;
const SPECIAL_FLOAT_RE = /^\s*([+-]?)(inf|infinity|nan)\s*$/i;

export function isDict(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Python truthiness. */
export function truthy(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Python ``int(value)``; throws TypeError/RangeError where Python would raise. */
export function pyInt(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("cannot convert float to integer");
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    if (!INT_RE.test(value)) throw new TypeError("invalid literal for int()");
    return Number.parseInt(value.replace(/_/g, "").trim(), 10);
  }
  throw new TypeError("int() argument must be a string or a number");
}

/** Python ``float(value)``. */
export function pyFloat(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const special = SPECIAL_FLOAT_RE.exec(value);
    if (special) {
      if (special[2].toLowerCase() === "nan") return NaN;
      return special[1] === "-" ? -Infinity : Infinity;
    }
    if (!FLOAT_RE.test(value)) throw new TypeError("could not convert string to float");
    return Number(value.replace(/_/g, "").trim());
  }
  throw new TypeError("float() argument must be a string or a real number");
}

/** Python ``round(x)`` / ``round(x, digits)``: correctly rounded, half to even. */
export function pyRound(x, digits = 0) {
  if (!Number.isFinite(x)) return x;
  return Number(fixed(x, digits));
}

function groupDigits(intPart) {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Python ``format(x, ".Nf")`` / ``format(x, ",.Nf")``.
 *
 * Python rounds the exact binary value (so 0.155 -> "0.15", since the double
 * is 0.15499...) and breaks exact ties to even. ``toFixed`` also rounds the
 * exact value but breaks ties away from zero, so only exact ties need fixing.
 */
export function fixed(x, digits, grouping = false) {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const negative = x < 0 || Object.is(x, -0);
  const ax = Math.abs(x);
  let out;
  if (ax >= 1e21) {
    // No fractional part at this magnitude; toFixed would switch to exponent form.
    out = BigInt(ax).toString() + (digits ? "." + "0".repeat(digits) : "");
  } else {
    out = ax.toFixed(digits);
    const exact = ax.toFixed(100); // exact decimal expansion for any tie candidate
    const point = exact.indexOf(".");
    const kept = exact.slice(0, point + (digits ? digits + 1 : 0));
    const rest = exact.slice(point + 1 + digits);
    if (/^50*$/.test(rest) && Number(kept.at(-1)) % 2 === 0) out = kept;
  }
  if (grouping) {
    const [intPart, frac] = out.split(".");
    out = groupDigits(intPart) + (frac === undefined ? "" : "." + frac);
  }
  return (negative ? "-" : "") + out;
}

/** Python ``format(int(x), ",")``. */
export function grouped(x) {
  return Math.trunc(x).toLocaleString("en-US", { maximumFractionDigits: 0 });
}

/** Python ``repr(float)``. */
export function floatRepr(x) {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa, expPart] = x.toExponential().split("e");
  const exp = Number(expPart);
  if (exp < -4 || exp >= 16) {
    const sign = exp < 0 ? "-" : "+";
    return `${mantissa}e${sign}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  let out;
  if (exp >= 0) {
    const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
    const frac = digits.slice(exp + 1) || "0";
    out = `${intPart}.${frac}`;
  } else {
    out = `0.${"0".repeat(-exp - 1)}${digits}`;
  }
  return (negative ? "-" : "") + out;
}

/** Python ``json.dumps(value, indent=2)`` (ASCII-escaped). */
export function jsonDumps(value) {
  return JSON.stringify(value, null, 2).replace(
    /[\u0080-￿]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

/** Python's lenient ``urllib.parse.unquote``. */
export function unquote(value) {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = Buffer.from(run.replace(/%/g, ""), "hex");
    return new TextDecoder("utf-8").decode(bytes);
  });
}

/** Python ``str.strip(chars)``. */
export function strip(value, chars) {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start])) start++;
  while (end > start && chars.includes(value[end - 1])) end--;
  return value.slice(start, end);
}
