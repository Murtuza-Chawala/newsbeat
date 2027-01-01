import { NEWS_INTERVAL_MS, STOCKS, type Quote, type Report } from "@rarebird/contracts";
import { boundedFetch } from "./bounded-fetch.js";
import { iso, type Memory } from "./memory.js";
import {
  companySearchTerm,
  makeReport,
  deduplicate,
  developing,
  isCompanyNews,
} from "./matching.js";
import { searchGoogleNews } from "./providers/googlenews.js";
import { EDGAR_URL, parseFilings } from "./providers/edgar.js";
import { assertFeedXml, parseFeed } from "./providers/rss.js";

export type Collection = {
  reports: Report[];
  quotes: Quote[];
  source_checks: number;
  sources_ok: number;
  notes: string[];
};
const MARKET_FEEDS = [
  { publisher: "CNBC Markets", url: "https://www.cnbc.com/id/10000664/device/rss/rss.html" },
  { publisher: "MarketWatch", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
];
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const object = (v: unknown): Record<string, any> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
const timely = (value: unknown, now: number): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) <= now;
export function parseStockSnapshot(
  data: unknown,
  stocks: typeof STOCKS,
  now: number,
  feed: "iex" | "sip",
): Quote[] {
  const rows = object(data);
  return stocks.flatMap((stock) => {
    const row = object(rows[stock.ticker]);
    const prices = (
      [
        ["latestTrade", "p", "trade"],
        ["minuteBar", "c", "minute_close"],
        ["dailyBar", "c", "daily_close"],
      ] as const
    )
      .flatMap(([field, key, kind]) => {
        const part = object(row[field]);
        return number(part[key]) && part[key] > 0 && timely(part.t, now)
          ? [{ price: part[key] as number, observed_at: part.t as string, kind }]
          : [];
      })
      .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
    const price = prices[0];
    if (!price) return [];
    const prior = object(row.prevDailyBar);
    const close =
      number(prior.c) &&
      prior.c > 0 &&
      timely(prior.t, now) &&
      Date.parse(prior.t) < Date.parse(price.observed_at)
        ? prior.c
        : null;
    return [
      {
        beat_id: stock.beat_id,
        symbol: stock.ticker,
        ...price,
        collected_at: iso(now),
        provider: "alpaca" as const,
        source_url: "https://alpaca.markets/data",
        feed,
        prior_close: close,
        change_percent: close ? (price.price / close - 1) * 100 : null,
      },
    ];
  });
}
// Different share classes can share the same search term.
const labels = new Map(STOCKS.map((s) => [s.ticker, s.label]));
const frequent = [
  "GOOGL",
  "BA",
  "NVDA",
  "UNH",
  "AMZN",
  "TSLA",
  "LLY",
  "JPM",
  "MSFT",
  "WMT",
  "XOM",
  "PFE",
  "AAPL",
  "GS",
  "F",
  "META",
  "AVGO",
  "NVO",
  "CVX",
  "DIS",
  "TSM",
  "V",
  "HD",
  "MRNA",
  "ORCL",
  "MRK",
  "PLTR",
  "BAC",
  "INTC",
  "DAL",
  "COST",
  "CRM",
].flatMap((ticker) => labels.get(ticker) ?? []);
const companies = [...new Set(labels.values())].filter((name) => !frequent.includes(name));
function rotate(names: string[], round: number, size: number) {
  return Array.from({ length: size }, (_, i) => names[(round * size + i) % names.length]!);
}
// Check urgent catalysts on every event search. Most searches omit the generic
// NYSE/NASDAQ terms that also match recaps.
const recurringEvents = [
  "SEC filing",
  "raises guidance",
  "cuts guidance",
  "agrees to acquire",
  "FDA approval",
  "wins contract",
  "wins approval",
  "FCC approval",
  "FDA approves",
  "recall",
  "recalls",
  "data breach",
  "withdraws guidance",
  "merger agreement",
];
const eventTerms = [
  [
    "NYSE",
    "NASDAQ",
    "appoints CEO",
    "quarterly results",
    "announces offering",
    "announces buyback",
  ],
  [
    "clinical trial",
    "launches investigation",
    "files for bankruptcy",
    "suspends production",
    "settles lawsuit",
  ],
  [
    "announces acquisition",
    "in talks to acquire",
    "awarded contract",
    "supply agreement",
    "announces partnership",
    "raises dividend",
    "cuts jobs",
  ],
];
const companyTerms = (names: string[]) => names.map(companySearchTerm);
const regularIds = new Set(STOCKS.filter((s) => !frequent.includes(s.label)).map((s) => s.beat_id));

const eventSearch = (round: number) => ({
  keywords: [...recurringEvents, ...eventTerms[round % eventTerms.length]!],
  hours: 1,
});
const issuerSearch = (group: number) => ({
  keywords: companyTerms(rotate(companies, group, 28)),
  hours: 5,
});

function rotatingSource(round: number) {
  const phase = round % 3;
  const publisher = phase === 0 ? MARKET_FEEDS[Math.floor(round / 3) % MARKET_FEEDS.length]! : null;
  // Keep the 32 busiest names out of five-hour result sets, where they
  // compete with smaller issuers. Both halves get a fresh check every 30 min.
  const searches = publisher
    ? []
    : [{ keywords: companyTerms(rotate(frequent, phase - 1, 16)), hours: 1 }];
  return { searches, publisher };
}

export function newsPlan(round: number) {
  const { searches, publisher } = rotatingSource(round);
  return {
    searches: [
      eventSearch(round),
      ...searches,
      issuerSearch(2 * round),
      issuerSearch(2 * round + 1),
    ],
    publisher,
  };
}

// One public check per UTC minute. A failed provider cannot stall other
// sources, and a delayed worker never tries to replay missed requests.
function minutePlan(now: number) {
  const minute = Math.floor(now / NEWS_INTERVAL_MS);
  const cycle = Math.floor(minute / 10);
  const slot = minute % 10;
  if (slot === 9) return { ...rotatingSource(cycle), edgar: false };
  if (slot === 1 || slot === 4 || slot === 7) return { searches: [], publisher: null, edgar: true };
  const search =
    slot === 2 || slot === 6
      ? issuerSearch(2 * cycle + Number(slot === 6))
      : eventSearch(4 * cycle + [0, 3, 5, 8].indexOf(slot));
  return { searches: [search], publisher: null, edgar: false };
}

export function collectMinuteNews(now: number, fetcher: typeof fetch = fetch): Promise<Collection> {
  return collectPlan(minutePlan(now), now, fetcher);
}

// Public feeds only, even when stock provider credentials exist.
export async function collectNews(
  round: number,
  now: number,
  fetcher: typeof fetch = fetch,
): Promise<Collection> {
  return collectPlan({ ...newsPlan(round), edgar: true }, now, fetcher);
}

async function collectPlan(
  { searches, publisher, edgar }: ReturnType<typeof newsPlan> & { edgar: boolean },
  now: number,
  fetcher: typeof fetch,
): Promise<Collection> {
  const request = boundedFetch(fetcher, AbortSignal.timeout(45_000));
  const tasks: Array<() => Promise<Report[]>> = searches.map(({ keywords, hours }) => async () => {
    const articles = await searchGoogleNews(
      keywords,
      { when: hours + "h", maxAttempts: 1, requestTimeoutMs: 6000 },
      request,
    );
    return articles.flatMap((a) => {
      const age = now - Date.parse(a.dateTime);
      if (!Number.isFinite(age) || age < 0 || age >= hours * 3600_000 || !isCompanyNews(a.title))
        return [];
      const row = makeReport(a.title, a.url, a.source.title, a.dateTime, now);
      if (!row) return [];
      // Only backfill concrete developments for the less frequently searched pool.
      if (
        age >= 2 * 3600_000 &&
        (!developing(row) || !row.candidates.some((id) => regularIds.has(id)))
      )
        return [];
      return [row];
    });
  });
  async function readXml(url: string) {
    const response = await request(url, {
      headers: {
        Accept: "application/rss+xml, application/atom+xml, application/xml",
        "User-Agent": "Newsbeat/1.0 (hello@rarebird.network)",
      },
    });
    if (!response.ok) throw new Error("news_source_unavailable");
    return response.text();
  }
  if (edgar)
    tasks.push(async () =>
      parseFilings(await readXml(EDGAR_URL)).flatMap((a) => {
        const row = makeReport(a.title, a.url, a.publisher, a.published_at, now);
        return row ? [row] : [];
      }),
    );
  if (publisher)
    tasks.push(async () => {
      const xml = await readXml(publisher.url);
      assertFeedXml(xml);
      return parseFeed(xml, publisher.publisher).flatMap((a) => {
        const row = makeReport(a.title, a.url, a.publisher, a.published_at ?? "", now);
        return row ? [row] : [];
      });
    });
  // Two waves cap concurrency without running one request per company.
  const results: PromiseSettledResult<Report[]>[] = [];
  for (let i = 0; i < tasks.length; i += 3)
    results.push(...(await Promise.allSettled(tasks.slice(i, i + 3).map((task) => task()))));
  const reports = deduplicate(
    [],
    results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
  );
  const notes: string[] = [];
  const sources_ok = results.filter((r) => r.status === "fulfilled").length;
  if (sources_ok < tasks.length)
    notes.push(
      tasks.length === 1
        ? "The scheduled news source was unavailable."
        : `${tasks.length - sources_ok} news sources were unavailable in this collection.`,
    );
  return { reports, quotes: [], source_checks: tasks.length, sources_ok, notes };
}
export async function collectProviders(
  previous: Memory,
  now: number,
  fetcher: typeof fetch = fetch,
): Promise<Collection> {
  const news = await collectNews(previous.coverage.news_round ?? 0, now, fetcher);
  const { reports, notes } = news;
  const request = boundedFetch(fetcher, AbortSignal.timeout(8000));
  const key = process.env.ALPACA_API_KEY?.trim() || process.env.APCA_API_KEY_ID?.trim();
  const secret = process.env.ALPACA_SECRET_KEY?.trim() || process.env.APCA_API_SECRET_KEY?.trim();
  let quotes: Quote[] = [];
  if (!key || !secret)
    notes.push(
      "Stock quotes are not configured. News remains available without market measurements.",
    );
  else {
    const identities = new Set(
      [...reports, ...previous.reports].flatMap((r) => r.candidates).slice(0, 240),
    );
    const stocks = STOCKS.filter((stock) => identities.has(stock.beat_id)).slice(0, 80);
    if (stocks.length) {
      const feed = process.env.NEWSBEAT_STOCK_FEED === "sip" ? "sip" : "iex";
      try {
        const response = await request(
          "https://data.alpaca.markets/v2/stocks/snapshots?" +
            new URLSearchParams({ symbols: stocks.map((s) => s.ticker).join(","), feed }),
          {
            headers: {
              "APCA-API-KEY-ID": key,
              "APCA-API-SECRET-KEY": secret,
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!response.ok) throw new Error("stock_provider_unavailable");
        quotes = parseStockSnapshot(await response.json(), stocks, now, feed);
        if (quotes.length < stocks.length)
          notes.push(
            `Quotes were returned for ${quotes.length} of ${stocks.length} requested companies.`,
          );
      } catch {
        notes.push("The stock quote provider was unavailable in this collection.");
      }
    }
  }
  return { ...news, quotes };
}
