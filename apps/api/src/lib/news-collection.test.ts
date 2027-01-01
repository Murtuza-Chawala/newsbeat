import assert from "node:assert/strict";
import { test } from "node:test";
import { STOCKS } from "@rarebird/contracts";
import { collectMinuteNews, collectNews, newsPlan } from "./providers.js";
import { priceTargets } from "./early-prices.js";
import { emptyMemory } from "./memory.js";
import { EDGAR_SOURCE, EDGAR_URL } from "./providers/edgar.js";
import { deduplicate, developing, makeReport, mappingId, screenPriorReports } from "./matching.js";

const now = Date.parse("2026-12-29T22:00:00Z");
test("the minute wire spends one public request per slot and keeps the full rotation", async () => {
  const names = new Set<string>();
  const publishers = new Set<string>();
  const events = new Set<string>();
  const calls: string[] = [];
  for (let i = 0; i < 270; i++) {
    const minute = now + i * 60_000;
    const result = await collectMinuteNews(minute, async (input) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (url.href === EDGAR_URL) return new Response("<feed></feed>");
      return new Response("<rss><channel></channel></rss>");
    });
    assert.equal(calls.length, i + 1);
    assert.equal(result.source_checks, 1);
    assert.equal(result.sources_ok, 1);
    assert.deepEqual(result.quotes, []);
    const url = new URL(calls[i]!);
    const slot = i % 10,
      cycle = Math.floor(minute / 600_000);
    const { searches, publisher } = newsPlan(cycle);
    if ([1, 4, 7].includes(slot)) {
      assert.equal(url.href, EDGAR_URL);
      continue;
    }
    if (slot === 9 && publisher) {
      assert.equal(url.href, publisher.url);
      publishers.add(url.href);
      continue;
    }
    assert.equal(url.hostname, "news.google.com");
    const query = url.searchParams.get("q")!;
    if ([0, 3, 5, 8].includes(slot)) {
      assert.match(query, /^when:1h .*"raises guidance"/);
      for (const phrase of [
        "recall",
        "recalls",
        "data breach",
        "FDA approves",
        "withdraws guidance",
        "merger agreement",
        "wins approval",
        "FCC approval",
      ])
        assert.ok(query.includes('"' + phrase + '"'), phrase);
      events.add(query);
      continue;
    }
    const expected = slot === 9 ? searches[1]! : searches.at(slot === 2 ? -2 : -1)!;
    assert.ok(query.startsWith("when:" + expected.hours + "h "));
    assert.deepEqual(
      [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
      expected.keywords,
    );
    for (const name of expected.keywords) names.add(name);
  }
  assert.equal(events.size, 3);
  assert.equal(publishers.size, 2);
  assert.equal(names.size, new Set(STOCKS.map((s) => s.label)).size);
});

test("a newly indexed recall enters the price queue on the next event search", async () => {
  const title = "Amazon recalls thousands of children’s clogs due to choking hazard";
  const published = Date.parse("2027-01-01T13:16:34Z");
  const checked = Date.parse("2027-01-01T13:18:10Z");
  const result = await collectMinuteNews(checked, async (input) => {
    const query = new URL(String(input)).searchParams.get("q")!;
    const item = query.includes('"recalls"')
      ? `<item><title>${title}</title><link>https://example.test/recall</link><source>Wire</source><pubDate>${new Date(published).toUTCString()}</pubDate></item>`
      : "";
    return new Response("<rss><channel>" + item + "</channel></rss>");
  });
  assert.equal(result.source_checks, 1);
  assert.equal(result.reports.length, 1);
  const report = result.reports[0]!;
  assert.equal(report.published_at, new Date(published).toISOString());
  assert.equal(report.first_seen_at, new Date(checked).toISOString());
  const memory = { ...emptyMemory(), reports: result.reports };
  const targets = priceTargets(memory, checked);
  assert.deepEqual(targets.symbols, ["AMZN"]);
  assert.equal(targets.jobs[0]?.ready, false);
  assert.equal(priceTargets(memory, checked + 120_000).jobs[0]?.ready, true);
  assert.deepEqual(priceTargets(memory, published + 3600_000).symbols, []);
});

test("a failed minute is not retried and does not displace the next source", async () => {
  const urls: string[] = [];
  const request: typeof fetch = async (input) => {
    urls.push(String(input));
    if (String(input) === EDGAR_URL) return new Response("limited", { status: 429 });
    const date = new Date(now + 60_000).toUTCString();
    return new Response(
      `<rss><channel><item><title>Tesla announces a battery recall</title><link>https://example.test/recall</link><source>Wire</source><pubDate>${date}</pubDate></item></channel></rss>`,
    );
  };
  const failed = await collectMinuteNews(now + 60_000, request);
  assert.deepEqual(urls, [EDGAR_URL]);
  assert.equal(failed.sources_ok, 0);
  assert.equal(failed.notes.length, 1);
  const next = await collectMinuteNews(now + 120_000, request);
  assert.equal(urls.length, 2);
  assert.equal(next.sources_ok, 1);
  assert.deepEqual(
    next.reports.map((r) => r.title),
    ["Tesla announces a battery recall"],
  );
  assert.equal(next.reports[0]?.first_seen_at, new Date(now + 120_000).toISOString());
});

test("27 checks cover every company search term from every starting phase", () => {
  const aliases = new Set([
    "Dave Inc",
    "Waters Corporation",
    "Cummins Inc",
    "Spire Inc",
    "onsemi",
    "Dow Inc",
    "Visa Inc",
    "Reliance Steel",
    "Nasdaq Inc",
    "APi Group",
    "Employers Holdings",
    "Northern Trust",
    "CooperCompanies",
    "Crown Holdings",
    "Dana Incorporated",
    "City Holding Company",
    "Ball Corporation",
    "Box Inc",
    "Carnival Corp",
    "Gap Inc",
    "Match Group",
    "Post Holdings",
    "Snap Inc",
    "Hub Group",
    "Booking Holdings",
    "BILL Holdings",
    "Target Corp",
    "Block Inc",
    "Fox Corp",
  ]);
  const searchable = new Set([...STOCKS.flatMap((s) => [s.label, ...s.keywords]), ...aliases]);
  for (const start of [0, 1, 2, 26, 513]) {
    const names = new Set<string>();
    for (let round = start; round < start + 27; round++) {
      const plan = newsPlan(round);
      const group = plan.searches.slice(1).flatMap((q) => q.keywords);
      assert.equal(new Set(group).size, plan.publisher ? 56 : 72);
      assert.equal(plan.searches.length + Number(!!plan.publisher) + 1, 5);
      assert.ok(plan.searches[0]!.keywords.includes("SEC filing"));
      for (const term of group) {
        assert.ok(searchable.has(term), term);
        names.add(term);
      }
    }
    for (const label of [
      "Dave",
      "Waters",
      "Williams",
      "Cummins",
      "Spire",
      "APi",
      "Employers",
      "Northern",
      "Cooper",
      "Snap",
      "Crown",
      "Gap",
      "Box",
      "Carnival",
    ])
      assert.ok(!names.has(label), label);
    assert.equal(names.size, new Set(STOCKS.map((s) => s.label)).size);
  }
  assert.notEqual(newsPlan(3).publisher!.url, newsPlan(0).publisher!.url);
  assert.equal(newsPlan(6).publisher!.url, newsPlan(0).publisher!.url);
});

test("each half hour separates fast-moving issuers from the longer rotation and keeps event coverage", () => {
  for (const start of [0, 1, 2, 26, 513]) {
    const frequent = new Set<string>(),
      regular = new Set<string>();
    let exchanges = 0;
    for (let i = 0; i < 3; i++) {
      const { searches, publisher } = newsPlan(start + i);
      const [market, ...issuers] = searches;
      assert.equal(market!.hours, 1);
      for (const phrase of [
        "raises guidance",
        "cuts guidance",
        "FDA approval",
        "agrees to acquire",
        "wins contract",
      ])
        assert.ok(market!.keywords.includes(phrase), phrase);
      if (market!.keywords.includes("NYSE")) exchanges++;
      assert.equal(issuers.filter((q) => q.hours === 1).length, publisher ? 0 : 1);
      for (const { keywords, hours } of issuers) {
        assert.equal(keywords.length, hours === 1 ? 16 : 28);
        for (const term of keywords) (hours === 1 ? frequent : regular).add(term);
      }
    }
    assert.equal(exchanges, 1);
    assert.equal(frequent.size, 32);
    assert.equal(regular.size, 168);
    for (const name of ["Google", "Ford Motor", "Tesla", "NVIDIA"])
      assert.ok(frequent.has(name), name);
    for (const name of frequent) assert.ok(!regular.has(name), name);
  }
});

test("older reports only fill gaps for less frequent issuers with concrete developments", async () => {
  const calls: string[] = [];
  const result = await collectNews(1, now, async (input) => {
    const url = new URL(String(input)),
      query = url.searchParams.get("q");
    if (!query) return new Response("<feed></feed>");
    calls.push(query);
    const item = (title: string, mins: number) =>
      `<item><title>${title}</title><link>https://example.test/${mins}</link><source>Wire</source><pubDate>${new Date(now - mins * 60_000).toUTCString()}</pubDate></item>`;
    const items = query.startsWith("when:1h")
      ? [
          item("Boston Scientific announces approval", 5),
          item("Chipotle announces an agreement", 65),
        ]
      : [
          item("Insulet announces a supply agreement", 270),
          item("Intel reports earnings", 190),
          item("Boeing announces a contract", 300),
          item("Insulet plans new factory", 245),
          item("Insulet reports quarterly results", 300),
        ];
    return new Response("<rss><channel>" + items.join("") + "</channel></rss>");
  });
  assert.equal(calls.filter((q) => q.startsWith("when:1h")).length, 2);
  assert.equal(calls.filter((q) => q.startsWith("when:5h")).length, 2);
  assert.ok(calls.some((q) => q.startsWith("when:1h") && q.includes('"Tesla"')));
  assert.ok(!calls.some((q) => q.startsWith("when:5h") && q.includes('"Tesla"')));
  assert.deepEqual(
    result.reports.map((r) => r.title),
    ["Boston Scientific announces approval", "Insulet announces a supply agreement"],
  );
  assert.equal(result.reports[1]?.published_at, new Date(now - 270 * 60_000).toISOString());
});

test("one failed source keeps other reports and never triggers retries or an extra request", async () => {
  const requests: string[] = [];
  const item = (title: string, age = 30000) =>
    `<item><title>${title}</title><link>https://example.test/a</link><source>Wire</source><pubDate>${new Date(now - age).toUTCString()}</pubDate></item>`;
  const result = await collectNews(0, now, async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url === EDGAR_URL) {
      assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /Newsbeat.*@/);
      return new Response("limited", { status: 429 });
    }
    const items = url.includes("news.google.com")
      ? [
          item("Tesla announces a battery recall"),
          item("Google confirms cyberattack on a model"),
          item("Best deals on Amazon for the holiday"),
          item("Walmart launches a pilot program", 3 * 3600_000),
          item("Tesla wins a new fleet contract", -1000),
          item("Tesla stock price today after technical analysis"),
        ].join("")
      : "";
    return new Response("<rss><channel>" + items + "</channel></rss>");
  });
  assert.equal(requests.length, 5);
  assert.equal(result.source_checks, 5);
  assert.equal(result.sources_ok, 4);
  assert.equal(result.notes.length, 1);
  assert.ok(requests.includes(newsPlan(0).publisher!.url));
  assert.deepEqual(result.quotes, []);
  assert.deepEqual(result.reports.map((r) => r.title).sort(), [
    "Google confirms cyberattack on a model",
    "Tesla announces a battery recall",
  ]);
  assert.ok(result.reports.every(developing));
});

test("SEC reports key by accession, match verified issuers only and survive import", () => {
  const title = "AXON ENTERPRISE, INC. · Form 8-K · 8.01 Other events";
  const filing = (n: string) =>
    makeReport(
      title,
      "https://www.sec.gov/Archives/edgar/data/1069183/00016282802608141" +
        n +
        "/0001628280-26-08141" +
        n +
        "-index.htm",
      EDGAR_SOURCE,
      new Date(now - 30000).toISOString(),
      now,
    )!;
  const a = filing("1"),
    b = filing("2");
  assert.deepEqual(a.candidates, [STOCKS.find((s) => s.ticker === "AXON")!.beat_id]);
  assert.ok(developing(a));
  assert.notEqual(a.id, b.id);
  assert.notEqual(mappingId(a, a.candidates[0]!), mappingId(b, b.candidates[0]!));
  assert.equal(deduplicate([a], [a, b]).length, 2);
  assert.equal(
    makeReport(
      "Tesla announces earnings",
      "https://example.test/a",
      EDGAR_SOURCE,
      a.published_at,
      now,
    ),
    null,
  );
});

test("wire bylines collapse and original issuer context survives business filtering", () => {
  const title = "Google confirms cyberattack on internal systems";
  const report = (headline: string) =>
    makeReport(headline, "https://example.test/x", "Wire", new Date(now - 1000).toISOString(), now);
  const a = report(title)!;
  const b = report(title + " By Reuters")!;
  assert.equal(deduplicate([a], [b]).length, 1);
  assert.equal(report("An issuer cancels shares in a second block buyback"), null);
  for (const [headline, symbol] of [
    ["BSX Recalls Medical Devices", "BSX"],
    ["BILL Holdings sets a merger vote", "BILL"],
  ])
    assert.deepEqual(report(headline!)?.candidates, [
      STOCKS.find((s) => s.ticker === symbol)!.beat_id,
    ]);
});

test("publication removes old unscored mistakes and preserves identity, discovery and scored evidence", () => {
  const base = makeReport(
    "Microsoft announces earnings",
    "https://example.test/a",
    "Wire",
    new Date(now - 60000).toISOString(),
    now,
  )!;
  const visa = STOCKS.find((s) => s.ticker === "V")!.beat_id;
  const immigration = { ...base, title: "New visa restrictions for travelers", candidates: [visa] };
  const split = {
    ...base,
    title: "Microsoft faces student visa restrictions",
    candidates: [...base.candidates, visa],
  };
  const judged = {
    ...immigration,
    scores: {
      [visa]: {
        identity: 0.1,
        materiality: 0.3,
        relevance: 0.1,
        novelty: 0.2,
        favorable: 0,
        adverse: 0,
        scored_at: base.first_seen_at,
        model: "test",
        sequence: 1,
        request_hash: "test",
      },
    },
  };
  const api = STOCKS.find((s) => s.ticker === "APG")!.beat_id;
  const mixed = {
    ...base,
    title: "Microsoft updates its Windows API",
    candidates: [...base.candidates, api],
  };
  const acronym = { ...base, title: "New API launches for developers", candidates: [api] };
  const filing = { ...acronym, source: EDGAR_SOURCE };
  assert.deepEqual(screenPriorReports([base, immigration, split, judged, mixed, acronym, filing]), [
    base,
    { ...split, candidates: base.candidates },
    judged,
    { ...mixed, candidates: base.candidates },
    filing,
  ]);
});

test("publication repairs a partially matched comparison without changing its identity", () => {
  const full = makeReport(
    "Nvidia vs. AMD: earnings comparison",
    "https://example.test/compare",
    "Wire",
    new Date(now - 60000).toISOString(),
    now,
  )!;
  assert.equal(full.candidates.length, 2);
  const old = { ...full, candidates: full.candidates.slice(0, 1) };
  const deal = { ...old, title: "Laptop at a record low price in the latest Amazon deal" };
  assert.deepEqual(screenPriorReports([old, deal]), [full]);
  assert.deepEqual(screenPriorReports([full]), [full]);
});
