import { describe, expect, it } from "vitest";

import type { Report } from "../../src/model.js";
import { SESSION_COOKIE, createSessionCookieValue } from "../../src/utils/googleAuth.js";
import {
  computeRunStats,
  formatDuration,
  formatRunCounts,
  renderRunsPage,
  selectRecentReports,
} from "../../src/utils/runs.js";
import worker from "../../src/worker.js";
import { MemoryD1Database, MemoryR2Bucket } from "./support/cloudflare.js";

const report = (overrides: Partial<Report>): Report => ({
  id: "11111111-2222-3333-4444-555555555555",
  repo: "org/repo",
  branch: "main",
  name: "run",
  status: "completed",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:10.000Z",
  ...overrides,
});

describe("computeRunStats", () => {
  it("counts mixed statuses and uses wall-clock duration", () => {
    const stats = computeRunStats({
      testResults: {
        a: { status: "passed", start: 1000, stop: 2000, duration: 1000 },
        b: { status: "failed", start: 1500, stop: 7000, duration: 5500 },
        c: { status: "broken", start: 900, stop: 1000, duration: 100 },
        d: { status: "skipped", start: 2000, stop: 2100, duration: 100 },
      },
    });

    expect(stats).toEqual({
      counts: { passed: 1, failed: 1, broken: 1, skipped: 1 },
      durationMs: 6100,
      status: "failed",
      total: 4,
    });
    expect(formatRunCounts(stats)).toBe("1 passed · 1 failed · 1 broken · 1 skipped");
  });

  it("handles empty data", () => {
    expect(computeRunStats({ testResults: {} })).toEqual({ counts: {}, durationMs: null, status: "unknown", total: 0 });
    expect(computeRunStats(null).total).toBe(0);
  });

  it("falls back to summed duration when start/stop are missing", () => {
    const stats = computeRunStats({
      testResults: { a: { status: "passed", duration: 30 }, b: { status: "skipped", duration: 20 } },
    });

    expect(stats.durationMs).toBe(50);
    expect(stats.status).toBe("passed");
  });

  it("is unknown when a status is unrecognised", () => {
    expect(computeRunStats({ testResults: { a: { status: "passed" }, b: { status: "unknown" } } }).status).toBe(
      "unknown",
    );
  });
});

describe("formatDuration", () => {
  it.each([
    [850, "850ms"],
    [42_000, "42s"],
    [379_000, "6m 19s"],
    [3_720_000, "1h 02m"],
  ])("formats %d", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe("selectRecentReports", () => {
  const reports = [
    report({ id: "a", completedAt: "2026-01-01T00:00:00Z" }),
    report({ id: "b", completedAt: "2026-03-01T00:00:00Z", branch: "dev" }),
    report({ id: "c", completedAt: null, createdAt: "2026-02-01T00:00:00Z", repo: "org/other" }),
  ];

  it("sorts newest first with createdAt fallback", () => {
    expect(selectRecentReports(reports).map((item) => item.id)).toEqual(["b", "c", "a"]);
  });

  it("filters by repo and branch and limits", () => {
    expect(selectRecentReports(reports, { repo: "org/repo" }).map((item) => item.id)).toEqual(["b", "a"]);
    expect(selectRecentReports(reports, { repo: "org/repo", branch: "dev" }).map((item) => item.id)).toEqual(["b"]);
    expect(selectRecentReports(reports, {}, 1)).toHaveLength(1);
  });
});

describe("renderRunsPage", () => {
  it("escapes values and links filters", () => {
    const html = renderRunsPage({
      email: "me@x.com",
      filter: { repo: "org/repo" },
      rows: [
        {
          report: report({ repo: "o/<r>", branch: 'b"&', name: "<script>x</script>" }),
          stats: computeRunStats({ testResults: { a: { status: "failed" } } }),
        },
      ],
    });

    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("o/&lt;r&gt;");
    expect(html).toContain(`/?repo=${encodeURIComponent("o/<r>")}&amp;branch=${encodeURIComponent('b"&')}`);
    expect(html).toContain('href="/11111111-2222-3333-4444-555555555555"');
    expect(html).toContain(">11111111<");
    expect(html).toContain("Signed in as me@x.com");
    expect(html).toContain('<a href="/">clear</a>');
    expect(html).toContain("pill failed");
  });

  it("shows dashes without stats and an empty state", () => {
    expect(renderRunsPage({ rows: [{ report: report({}), stats: null }] })).toContain('<span class="muted">—</span>');
    expect(renderRunsPage({ rows: [] })).toContain("No runs published yet.");
  });
});

describe("GET /", () => {
  const SECRET = "s";
  const env = () => ({
    ACCESS_TOKEN: "tok",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "cs",
    REPORTS_BUCKET: new MemoryR2Bucket(),
    REPORTS_DB: new MemoryD1Database(),
    SECRET,
  });
  const ctx = { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext;
  const call = (e: ReturnType<typeof env>, path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://x.test${path}`, init), e as never, ctx) as Promise<Response>;

  it("renders a run row with stats and honours filters", async () => {
    const e = env();
    const auth = { "authorization": "Bearer tok", "content-type": "application/json" };
    const token = (await (await call(e, "/api/token", { headers: auth, method: "POST" })).json()) as {
      access_token: string;
    };
    const headers = { "authorization": `Bearer ${token.access_token}`, "content-type": "application/json" };

    await call(e, "/api/reports", {
      body: JSON.stringify({
        repo: "org/repo",
        branch: "main",
        reportUuid: "abcdef12-0000-0000-0000-000000000000",
        reportName: "nightly",
      }),
      headers,
      method: "POST",
    });
    const done = await call(e, "/api/reports/abcdef12-0000-0000-0000-000000000000/complete", {
      body: JSON.stringify({
        historyPoint: {
          testResults: {
            a: { status: "passed", start: 0, stop: 379000 },
            b: { status: "failed", start: 10, stop: 20 },
          },
        },
      }),
      headers,
      method: "POST",
    });

    expect(done.status).toBe(200);

    const cookie = { cookie: `${SESSION_COOKIE}=${await createSessionCookieValue("a@b.c", SECRET, 60)}` };
    const response = await call(e, "/", { headers: cookie });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("nightly");
    expect(html).toContain("abcdef12");
    expect(html).toContain("1 passed · 1 failed");
    expect(html).toContain("6m 19s");
    expect(html).toContain("Signed in as a@b.c");

    expect(await (await call(e, "/?repo=org/other", { headers: cookie })).text()).toContain("No runs published yet.");
    expect(await (await call(e, "/?repo=org/repo&branch=nope", { headers: cookie })).text()).toContain(
      "No runs published yet.",
    );
  });
});
