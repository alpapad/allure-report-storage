import type { Report, StaticFileStore } from "../model.js";
import type { ReportRepository } from "../repositories/api.js";
import { readSerializedHistoryDataPoint } from "./history.js";
import { buildReportUrl, escapeHtml, renderPage } from "./reports.js";

export type RunOverallStatus = "passed" | "failed" | "unknown";

export interface RunStats {
  counts: Record<string, number>;
  durationMs: number | null;
  status: RunOverallStatus;
  total: number;
}

export interface RunRow {
  report: Report;
  stats: RunStats | null;
}

export interface RunsFilter {
  branch?: string;
  repo?: string;
}

export const RUNS_LIMIT = 50;
const FETCH_CONCURRENCY = 10;
const statusOrder = ["passed", "failed", "broken", "skipped", "unknown"];

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Computes status counts, wall-clock duration and an overall status from a stored history data point. */
export const computeRunStats = (dataPoint: unknown): RunStats => {
  const rawResults =
    dataPoint && typeof dataPoint === "object" ? (dataPoint as { testResults?: unknown }).testResults : undefined;
  const results =
    rawResults && typeof rawResults === "object"
      ? Object.values(rawResults as Record<string, unknown>).filter(
          (item): item is Record<string, unknown> => !!item && typeof item === "object",
        )
      : [];
  const counts: Record<string, number> = {};
  let minStart = Infinity;
  let maxStop = -Infinity;
  let durationSum = 0;
  let hasDuration = false;

  for (const result of results) {
    const status = typeof result.status === "string" && result.status ? result.status : "unknown";

    counts[status] = (counts[status] ?? 0) + 1;

    if (isNumber(result.start)) {
      minStart = Math.min(minStart, result.start);
    }

    if (isNumber(result.stop)) {
      maxStop = Math.max(maxStop, result.stop);
    }

    if (isNumber(result.duration)) {
      durationSum += result.duration;
      hasDuration = true;
    }
  }

  const total = results.length;
  let durationMs: number | null = null;

  if (Number.isFinite(minStart) && Number.isFinite(maxStop) && maxStop >= minStart) {
    durationMs = maxStop - minStart;
  } else if (hasDuration) {
    durationMs = durationSum;
  }

  const passedLike = (counts.passed ?? 0) + (counts.skipped ?? 0);
  const status: RunOverallStatus =
    (counts.failed ?? 0) + (counts.broken ?? 0) > 0
      ? "failed"
      : total > 0 && passedLike === total
        ? "passed"
        : "unknown";

  return { counts, durationMs, status, total };
};

/** Formats milliseconds as `850ms`, `42s`, `6m 19s` or `1h 02m`. */
export const formatDuration = (ms: number): string => {
  if (!isNumber(ms) || ms < 0) {
    return "—";
  }

  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }

  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
};

export const formatRunCounts = (stats: RunStats): string => {
  const parts = Object.entries(stats.counts)
    .sort(([a], [b]) => {
      const ai = statusOrder.indexOf(a);
      const bi = statusOrder.indexOf(b);

      return (ai === -1 ? statusOrder.length : ai) - (bi === -1 ? statusOrder.length : bi) || a.localeCompare(b);
    })
    .map(([status, count]) => `${count} ${status}`);

  return parts.length > 0 ? parts.join(" · ") : "0 tests";
};

const runTimestamp = (report: Report): number => {
  const time = Date.parse(report.completedAt ?? report.createdAt);

  return Number.isNaN(time) ? 0 : time;
};

/** Applies repo/branch filters, sorts newest first and keeps the first `limit` reports. */
export const selectRecentReports = (reports: Report[], filter: RunsFilter = {}, limit = RUNS_LIMIT): Report[] =>
  reports
    .filter(
      (report) => (!filter.repo || report.repo === filter.repo) && (!filter.branch || report.branch === filter.branch),
    )
    .sort((left, right) => runTimestamp(right) - runTimestamp(left))
    .slice(0, limit);

const mapWithConcurrency = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const output = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;

      output[index] = await fn(items[index]!);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return output;
};

const loadRunStats = async (fileStore: StaticFileStore, report: Report): Promise<RunStats | null> => {
  try {
    const data = await readSerializedHistoryDataPoint(fileStore, report);

    return data ? computeRunStats(JSON.parse(new TextDecoder().decode(data))) : null;
  } catch {
    return null;
  }
};

/** Collects the most recent completed runs across repositories together with their stats. */
export const loadRecentRuns = async (
  reportsRepository: ReportRepository,
  fileStore: StaticFileStore,
  filter: RunsFilter = {},
  limit = RUNS_LIMIT,
): Promise<RunRow[]> => {
  const repos: string[] = [];

  if (filter.repo) {
    repos.push(filter.repo);
  } else {
    let afterRepo: string | undefined;

    do {
      const page = await reportsRepository.listLatestCompletedPage({ afterRepo, limit: 200 });

      repos.push(...page.reports.map((report) => report.repo));
      afterRepo = page.nextRepo ?? undefined;
    } while (afterRepo);
  }

  const perRepo = await Promise.all(
    [...new Set(repos)].map((repo) =>
      reportsRepository.listCompleted(filter.branch ? { repo, branch: filter.branch } : { repo }),
    ),
  );
  const selected = selectRecentReports(perRepo.flat(), filter, limit);

  return mapWithConcurrency(selected, FETCH_CONCURRENCY, async (report) => ({
    report,
    stats: await loadRunStats(fileStore, report),
  }));
};

const formatStarted = (report: Report): string => {
  const iso = report.completedAt ?? report.createdAt;
  const date = new Date(iso);

  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
};

const runsCss = `
main { overflow: visible; }
h1 { margin: 0 0 8px; font-size: 18px; }
.meta { margin-bottom: 16px; color: #011228ad; font-size: 12px; }
.meta a { text-decoration: underline; }
.filter { margin-bottom: 12px; }
table.runs { border-collapse: separate; border-spacing: 0; width: 100%; font-size: 13px; }
table.runs th { position: sticky; top: 0; z-index: 1; background: #f1f5f7ff; text-align: left; padding: 6px 12px; border-bottom: 1px solid #011228330; white-space: nowrap; }
table.runs td { padding: 6px 12px; border-bottom: 1px solid #01122818; white-space: nowrap; }
table.runs tbody tr:hover td { background: #01122810; }
table.runs tbody tr[data-href] { cursor: pointer; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; color: #fff; background: #8a94a3; }
.pill.passed { background: #1f9d55; }
.pill.failed { background: #d64545; }
.pill.unknown { background: #8a94a3; }
.muted { color: #011228ad; }
`;

const renderRunRow = (row: RunRow): string => {
  const { report, stats } = row;
  const reportHref = escapeHtml(buildReportUrl(report.id));
  const repoHref = escapeHtml(`/?repo=${encodeURIComponent(report.repo)}`);
  const branchHref = escapeHtml(
    `/?repo=${encodeURIComponent(report.repo)}&branch=${encodeURIComponent(report.branch)}`,
  );
  const name = report.name ? escapeHtml(report.name) : "—";
  const iso = report.completedAt ?? report.createdAt;

  return `<tr data-href="${reportHref}"><td><time datetime="${escapeHtml(iso)}">${escapeHtml(formatStarted(report))}</time></td><td><a href="${repoHref}">${escapeHtml(report.repo)}</a></td><td><a href="${branchHref}">${escapeHtml(report.branch)}</a></td><td><a href="${reportHref}">${name}</a></td><td>${
    stats ? `<span class="pill ${stats.status}">${stats.status}</span>` : '<span class="muted">—</span>'
  }</td><td>${stats ? escapeHtml(formatRunCounts(stats)) : '<span class="muted">—</span>'}</td><td>${
    stats && stats.durationMs !== null ? escapeHtml(formatDuration(stats.durationMs)) : '<span class="muted">—</span>'
  }</td><td><a href="${reportHref}">${escapeHtml(report.id.slice(0, 8))}</a></td></tr>`;
};

/** The start page: recent runs across repositories, optionally filtered by repo and branch. */
export const renderRunsPage = (input: { email?: string | null; filter?: RunsFilter; rows: RunRow[] }): string => {
  const filter = input.filter ?? {};
  const treeLinks = [...new Set(input.rows.map((row) => row.report.repo))]
    .sort((a, b) => a.localeCompare(b))
    .map((repo) => `<a href="${escapeHtml(`/reports/tree?repo=${encodeURIComponent(repo)}`)}">${escapeHtml(repo)}</a>`)
    .join(" · ");
  const filterHtml =
    filter.repo || filter.branch
      ? `<div class="filter">Filter: ${escapeHtml(filter.repo ?? "")}${filter.branch ? ` / ${escapeHtml(filter.branch)}` : ""} · <a href="/">clear</a>${
          filter.repo
            ? ` · <a href="${escapeHtml(`/reports/tree?repo=${encodeURIComponent(filter.repo)}`)}">tree</a>`
            : ""
        }</div>`
      : "";
  const session = input.email ? `Signed in as ${escapeHtml(input.email)} · <a href="/auth/logout">Sign out</a>` : "";
  const table =
    input.rows.length > 0
      ? `<table class="runs"><thead><tr><th>Published</th><th>Repo</th><th>Branch</th><th>Name</th><th>Status</th><th>Tests</th><th>Duration</th><th>Report</th></tr></thead><tbody>${input.rows.map((row) => renderRunRow(row)).join("")}</tbody></table>`
      : "<p>No runs published yet.</p>";

  return renderPage(
    `<h1>Allure reports</h1><div class="meta">${session}${session && treeLinks ? "<br>" : ""}${treeLinks ? `Trees: ${treeLinks}` : ""}</div>${filterHtml}${table}<script>document.addEventListener("click",function(e){if(e.target.closest("a"))return;var r=e.target.closest("tr[data-href]");if(!r)return;if(e.metaKey||e.ctrlKey){window.open(r.dataset.href,"_blank")}else{location.href=r.dataset.href}});</script>`,
    runsCss,
  );
};
