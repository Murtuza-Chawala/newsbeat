import {
  STOCKS,
  FRESH_MS,
  NEWS_FRESH_MS,
  quoteFreshMs,
  FeedSchema,
  useful,
  type Report,
  type Signal,
  type Feed,
} from "@rarebird/contracts";
import { earlyCandidate, QUIET_LIMIT } from "./early-prices.js";
import { EDGAR_SOURCE } from "./providers/edgar.js";
import { developingNews } from "./stories.js";
import { iso, pruneMemory, RETENTION_MS, type Memory } from "./memory.js";
const stocks = new Map(STOCKS.map((s) => [s.beat_id, s]));
function catalyst(report: Report) {
  const kinds: Array<[RegExp, string]> = [
    [/\b(?:earnings|guidance|revenue|profit)\b/i, "Earnings & guidance"],
    [/\b(?:merger|acquir\w*|buyout)\b/i, "Corporate transaction"],
    [/\b(?:FDA|approv\w*|recall|lawsuit|investigat\w*)\b/i, "Regulatory & legal"],
    [/\b(?:dividend|buyback|offering|financing)\b/i, "Capital allocation"],
    [/\b(?:contract|launch\w*|partner\w*|outage)\b/i, "Business development"],
  ];
  return kinds.find(([pattern]) => pattern.test(report.title))?.[1] ?? "Company development";
}

const REPORT_LIMIT = 100;
const FIRST_PAGE = 21;

// Promote concrete recent events before applying the public cap. Keep UTC
// order inside each section, then make room for a wider range of issuers.
function selectReports(input: Report[], scoped: boolean, now: number) {
  const leads: Report[] = [],
    rest: Report[] = [];
  for (const report of input) {
    if (developingNews(report, now)) leads.push({ ...report, developing_news: true });
    else rest.push(report);
  }
  const rows = [...leads, ...rest];
  if (rows.length <= REPORT_LIMIT) return rows;
  if (scoped) return rows.slice(0, REPORT_LIMIT);
  const selected = new Set<Report>();
  const covered = new Set<string>();
  for (const row of rows) {
    if (selected.size >= FIRST_PAGE && row.candidates.every((id) => covered.has(id))) continue;
    selected.add(row);
    for (const id of row.candidates) covered.add(id);
    if (selected.size === REPORT_LIMIT) break;
  }
  for (const row of rows) {
    if (selected.size === REPORT_LIMIT) break;
    selected.add(row);
  }
  return rows.filter((row) => selected.has(row));
}

export function buildFeed(
  input: Memory,
  now: number,
  flags = { collection: false, scoring: false },
  symbol?: string,
): Feed {
  const memory = pruneMemory(input, now);
  const matchingId = symbol
    ? STOCKS.find((s) => s.ticker === symbol.toUpperCase())?.beat_id
    : undefined;
  // Keep the original judgment and receipt in storage, but don't associate
  // a rejected namesake with a ticker, its quote, or its public news count.
  const rows = memory.reports.flatMap((report) => {
    const candidates =
      report.source === EDGAR_SOURCE
        ? report.candidates
        : report.candidates.filter((id) => (report.scores[id]?.identity ?? 1) >= 0.5);
    if (!candidates.length || (symbol && (!matchingId || !candidates.includes(matchingId))))
      return [];
    if (candidates.length === report.candidates.length) return [report];
    const scores = Object.fromEntries(
      Object.entries(report.scores).filter(([id]) => candidates.includes(id)),
    );
    return [{ ...report, candidates, scores }];
  });
  const groups = new Map<
    string,
    Array<{ report: Report; judgment: Signal["judgment"]; rank: number }>
  >();
  for (const report of rows)
    for (const id of report.candidates) {
      const judgment = report.scores[id];
      if (!useful(judgment) || (symbol && id !== matchingId)) continue;
      const rank =
        judgment.materiality *
        (0.4 + 0.6 * judgment.novelty) *
        Math.max(0.05, 1 - (now - Date.parse(report.published_at)) / RETENTION_MS);
      groups.set(id, [...(groups.get(id) ?? []), { report, judgment, rank }]);
    }
  const signals: Signal[] = [];
  for (const [id, evidence] of groups) {
    const company = stocks.get(id);
    if (!company) continue;

    const quote =
      memory.quotes[id]?.beat_id === id && memory.quotes[id]?.symbol === company.ticker
        ? memory.quotes[id]!
        : null;
    const at = quote ? Date.parse(quote.observed_at) : NaN;
    const currentQuote =
      !!quote && quote.kind !== "daily_close" && at <= now && now - at < quoteFreshMs(quote);
    const ranked = evidence
      .map((item) => {
        const { report, judgment } = item;
        const published = Date.parse(report.published_at);
        const firstSeen = Date.parse(report.first_seen_at);
        const check = memory.price_checks?.find(
          (c) =>
            c.report_id === report.id &&
            c.published_at === report.published_at &&
            c.beat_id === id &&
            c.feed === quote?.feed &&
            c.observed_at === quote.observed_at &&
            quote.kind === "minute_close" &&
            Date.parse(c.baseline_at) <= published &&
            published - Date.parse(c.baseline_at) <= 180000 &&
            at - 60000 >= Math.max(published, firstSeen),
        );
        // Legacy operator snapshots contain point samples. Never substitute those
        // for an incomplete or mismatched scheduled minute-bar measurement.
        const samples = memory.price_checks === undefined ? (memory.samples[id] ?? []) : [];
        const baseline: [number, number] | undefined = check
          ? [Date.parse(check.baseline_at), check.baseline_price]
          : samples.filter(([t]) => t < published && published - t <= 30 * 60000).at(-1);
        const reaction =
          currentQuote && baseline && at >= firstSeen && at > published
            ? (quote.price / baseline[1] - 1) * 100
            : null;
        const peak =
          reaction !== null && baseline
            ? Math.max(
                Math.abs(reaction),
                check?.peak_abs_percent ?? 0,
                ...samples
                  .filter(([t]) => t > baseline[0] && t <= at)
                  .map(([, p]) => Math.abs(p / baseline[1] - 1) * 100),
              )
            : null;
        const early =
          peak !== null &&
          Number(peak.toFixed(8)) < QUIET_LIMIT &&
          judgment.novelty >= 0.65 &&
          earlyCandidate(report, now);
        return { ...item, published, baseline, reaction, peak, early };
      })
      .sort((a, b) => Number(b.early) - Number(a.early) || b.rank - a.rank);
    const { report, judgment, rank, published, baseline, reaction, peak, early } = ranked[0]!;
    const kind = early
      ? "developing"
      : reaction !== null && Number(Math.abs(reaction).toFixed(8)) >= 0.5
        ? "market_move"
        : "news_watch";
    const context = early
      ? `TypeSafe AI flagged new, material news. The largest observed move since the pre-report price was ${peak!.toFixed(3)}%, below the 0.35% threshold.`
      : kind === "news_watch" && judgment.novelty < 0.65
        ? `The report is relevant, but its novelty score of ${judgment.novelty.toFixed(2)} is below the 0.65 early-watch threshold.`
        : kind === "news_watch" && peak !== null && peak >= QUIET_LIMIT
          ? `The stock already moved as much as ${peak.toFixed(2)}% from its pre-report price.`
          : reaction !== null
            ? `The available quote is ${reaction >= 0 ? "up" : "down"} ${Math.abs(reaction).toFixed(2)}% from the pre-report observation. The timing does not establish that the story caused the move.`
            : currentQuote
              ? "Material company reporting. There is no comparable pre-report measurement, so the price reaction is unconfirmed."
              : "Material company reporting. A current market measurement is unavailable, so the price reaction is unconfirmed.";
    signals.push({
      id: `${memory.epoch}:${report.id}:${id}`,
      beat_id: id,
      ticker: company.ticker,
      company: company.label,
      kind,
      headline: report.title,
      context,
      catalyst: catalyst(report),
      direction:
        judgment.favorable >= 0.65 && judgment.favorable > judgment.adverse + 0.15
          ? "favorable"
          : judgment.adverse >= 0.65 && judgment.adverse > judgment.favorable + 0.15
            ? "adverse"
            : "mixed",
      priority: Math.round(rank * 1000) / 10,
      published_at: report.published_at,
      expires_at: iso(published + RETENTION_MS),
      evidence: ranked.slice(0, 5).map((e) => e.report),
      judgment,
      market: {
        quote,
        status: currentQuote ? "current" : quote ? "last_observation" : "unavailable",
        reaction_percent: reaction,
        baseline_price: baseline?.[1],
        peak_abs_percent: peak ?? undefined,
        baseline_at: baseline ? iso(baseline[0]) : null,
        reaction_start: reaction !== null && baseline ? iso(baseline[0]) : null,
        reaction_end: reaction !== null ? quote!.observed_at : null,
      },
    });
  }
  const generated = memory.generated_at ? Date.parse(memory.generated_at) : NaN;
  signals.sort(
    (a, b) =>
      Number(b.kind === "developing") - Number(a.kind === "developing") || b.priority - a.priority,
  );
  const primary = new Set(
    signals.filter((s) => s.kind === "developing").map((s) => s.evidence[0]?.id),
  );
  const reports = selectReports(
    primary.size
      ? [...rows].sort((a, b) => Number(primary.has(b.id)) - Number(primary.has(a.id)))
      : rows,
    Boolean(symbol),
    now,
  );
  const visible = new Set(reports.flatMap((r) => r.candidates));
  const quotes = Object.entries(memory.quotes)
    .filter(
      ([id, q]) =>
        q.beat_id === id &&
        visible.has(id) &&
        (!symbol || id === matchingId) &&
        stocks.get(id)?.ticker === q.symbol,
    )
    .map(([, q]) => q)
    .slice(0, 80);
  return FeedSchema.parse({
    version: 1,
    generated_at: memory.generated_at,
    expires_at: memory.generated_at ? iso(generated + RETENTION_MS) : null,
    status: !memory.generated_at
      ? "unavailable"
      : now >= generated && now - generated < (flags.collection ? NEWS_FRESH_MS : FRESH_MS)
        ? "current"
        : "stale",
    coverage: {
      collection_enabled: flags.collection,
      scoring_enabled: flags.scoring,
      news_round: memory.coverage.news_round ?? 0,
      source_checks: memory.coverage.news_requests,
      sources_ok: memory.coverage.news_sources,
      reports: rows.length,
      scored_matches: rows.reduce((n, r) => n + Object.keys(r.scores).length, 0),
      pending_matches: rows.reduce(
        (n, r) => n + r.candidates.filter((id) => !r.scores[id]).length,
        0,
      ),
      quotes: quotes.length,
      ...(!symbol && memory.coverage.price_check && { price_check: memory.coverage.price_check }),
      scoring: memory.coverage.scoring,
      notes: memory.coverage.notes,
    },
    signals: signals.slice(0, 80),
    quotes,
    reports,
  });
}
