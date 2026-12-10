// Minimal client for the Cursor dashboard usage API (no dependencies).
//
// Endpoints used (all on https://cursor.com):
//   GET  /api/auth/me                                  -> {email, id, sub, ...}
//   GET  /api/usage?user=<id>                          -> legacy counter + startOfMonth
//   POST /api/dashboard/get-aggregated-usage-events    -> per-model tokens + cents
//   POST /api/dashboard/get-filtered-usage-events      -> per-event log (paginated)
//   POST /api/dashboard/get-current-period-usage       -> cycle limits (primary)
//   GET  /api/usage-summary                            -> cycle limits (fallback)
//
// State-changing POSTs require an `Origin: https://cursor.com` header (CSRF guard).
// Auth is the `WorkosCursorSessionToken` cookie, value `<sub>::<jwt>` (the `::`
// is sent URL-encoded as `%3A%3A`).

import { VERSION } from "./version.js";

export const BASE = "https://cursor.com";
export const USER_AGENT = `cursor-usage/${VERSION}`;

export class CursorAPIError extends Error {
  constructor(status, url) {
    const hint = status === 401 || status === 403 ? "; sign in to Cursor again" : "";
    super(`HTTP ${status} from ${url}${hint}`);
    this.name = "CursorAPIError";
    this.status = status;
  }
}

export class CursorClient {
  #cookie;
  #timeout;

  constructor(cookieValue, timeout = 30_000) {
    this.#cookie = "WorkosCursorSessionToken=" + cookieValue.replaceAll("::", "%3A%3A");
    this.#timeout = timeout;
  }

  async request(path, method = "GET", body = undefined) {
    const url = BASE + path;
    const endpoint = url.split("?", 1)[0];
    let init;
    try {
      const headers = new Headers({
        Cookie: this.#cookie,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      });
      init = { method, headers, redirect: "manual" };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        headers.set("Content-Type", "application/json");
        headers.set("Origin", BASE); // required: dashboard CSRF check
      }
    } catch {
      // An invalid header can appear verbatim in the library error.
      throw new Error(`invalid request or JSON response from ${endpoint}`);
    }

    let resp;
    try {
      // redirect: "manual" keeps the Cookie header from reaching redirect targets.
      resp = await globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeout) });
    } catch {
      throw new Error(`could not reach ${endpoint}`);
    }
    if (resp.status < 200 || resp.status > 299) {
      await resp.body?.cancel().catch(() => {});
      throw new CursorAPIError(resp.status, endpoint);
    }
    let raw;
    try {
      raw = await resp.text();
    } catch {
      throw new Error(`could not reach ${endpoint}`);
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`invalid request or JSON response from ${endpoint}`);
    }
  }

  // -- endpoints ---------------------------------------------------------
  me() {
    return this.request("/api/auth/me");
  }

  usage(userId) {
    return this.request(`/api/usage?user=${userId}`);
  }

  aggregatedUsage(userId, startMs, endMs) {
    return this.request("/api/dashboard/get-aggregated-usage-events", "POST", {
      teamId: 0, startDate: String(startMs), endDate: String(endMs), userId,
    });
  }

  eventsPage(userId, startMs, endMs, page, pageSize) {
    return this.request("/api/dashboard/get-filtered-usage-events", "POST", {
      teamId: 0, startDate: String(startMs), endDate: String(endMs), userId, page, pageSize,
    });
  }

  currentPeriodUsage() {
    return this.request("/api/dashboard/get-current-period-usage", "POST", {});
  }

  usageSummary() {
    return this.request("/api/usage-summary");
  }

  /**
   * Fetch every usage event in the window by paginating.
   * Returns `{events, total}`. `progress(fetched, total)` is called after each page.
   */
  async allEvents(userId, startMs, endMs, { pageSize = 1000, progress } = {}) {
    const first = await this.eventsPage(userId, startMs, endMs, 1, pageSize);
    const total = Number.parseInt(first?.totalUsageEventsCount || 0, 10) || 0;
    const events = [...(first?.usageEventsDisplay ?? [])];
    progress?.(events.length, total);
    let page = 2;
    while (events.length < total && page <= 1000) { // 1000-page safety cap
      const chunk = await this.eventsPage(userId, startMs, endMs, page, pageSize);
      const rows = chunk?.usageEventsDisplay ?? [];
      if (!rows.length) break;
      events.push(...rows);
      progress?.(events.length, total);
      page += 1;
    }
    return { events, total };
  }
}
