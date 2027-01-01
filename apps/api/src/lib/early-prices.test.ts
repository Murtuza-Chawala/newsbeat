import assert from "node:assert/strict";
import { test } from "node:test";
import { earlyCandidate, priceTargets } from "./early-prices.js";
import { makeReport } from "./matching.js";
import { emptyMemory } from "./memory.js";
import { buildFeed } from "./signals.js";

test("the early price window expires at publication plus one hour, not discovery plus one hour", () => {
  const report = makeReport(
    "Apple raises guidance after iPhone demand update",
    "https://example.test/article",
    "Test Publisher",
    "2026-12-30T14:00:00.000Z",
    Date.parse("2026-12-30T14:58:00.000Z"),
  );
  assert.ok(report);
  const memory = emptyMemory();
  memory.reports = [report];

  const clocks = [
    ["2026-12-30T14:59:59.999Z", true, ["AAPL"]],
    ["2026-12-30T15:00:00.000Z", false, []],
    ["2026-12-30T15:00:00.001Z", false, []],
  ] as const;
  for (const [clock, expected, symbols] of clocks) {
    const now = Date.parse(clock);
    assert.equal(earlyCandidate(report, now), expected, clock);
    assert.deepEqual(priceTargets(memory, now).symbols, symbols, clock);
  }

  const feed = buildFeed(memory, Date.parse("2026-12-30T15:00:00.000Z"));
  assert.deepEqual(
    feed.reports.map((item) => item.id),
    [report.id],
  );
});
