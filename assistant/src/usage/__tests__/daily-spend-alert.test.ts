import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { listEvents } from "../../notifications/events-store.js";
import { getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  checkDailySpendAlert,
  DAILY_SPEND_CHECK_INTERVAL_MS,
  resetDailySpendAlertForTesting,
} from "../daily-spend-alert.js";

await initializeDb();

const NOON = new Date(2026, 10, 30, 12, 0, 0);

function recordSpend(costUsd: number, at: Date): void {
  getSqlite().run(
    `INSERT INTO llm_usage_events
       (id, created_at, conversation_id, actor, provider, model,
        input_tokens, output_tokens, estimated_cost_usd, pricing_status)
     VALUES (?, ?, NULL, 'main_agent', 'test', 'test-model', 0, 0, ?, 'priced')`,
    [crypto.randomUUID(), at.getTime(), costUsd],
  );
}

function spendAlerts() {
  return listEvents({ sourceEventName: "usage.daily_spend_alert" });
}

beforeEach(() => {
  getSqlite().run("DELETE FROM llm_usage_events");
  getSqlite().run("DELETE FROM notification_events");
  resetDailySpendAlertForTesting();
  setConfig("notifications", { dailySpendAlertUsd: 10 });
});

describe("checkDailySpendAlert", () => {
  test("alerts once today's spend passes the threshold", async () => {
    // GIVEN $12.40 spent today against a $10.00 threshold
    recordSpend(12.4, new Date(2026, 10, 30, 9, 0, 0));

    await checkDailySpendAlert(NOON);

    // THEN one alert names the spend and the threshold
    const alerts = spendAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.dedupeKey).toBe("usage-daily-spend:2026-11-30");
    const payload = z
      .object({ requestedMessage: z.string() })
      .parse(JSON.parse(alerts[0]!.payloadJson));
    expect(payload.requestedMessage).toContain("$12.40");
    expect(payload.requestedMessage).toContain("$10.00");
  });

  test("stays quiet while today's spend is under the threshold", async () => {
    recordSpend(4, new Date(2026, 10, 30, 9, 0, 0));

    await checkDailySpendAlert(NOON);

    expect(spendAlerts()).toHaveLength(0);
  });

  test("counts only today: yesterday's spend does not trip today's alert", async () => {
    recordSpend(50, new Date(2026, 10, 29, 23, 0, 0));
    recordSpend(1, new Date(2026, 10, 30, 1, 0, 0));

    await checkDailySpendAlert(NOON);

    expect(spendAlerts()).toHaveLength(0);
  });

  test("alerts at most once a day, even from a second process", async () => {
    recordSpend(12, new Date(2026, 10, 30, 9, 0, 0));
    await checkDailySpendAlert(NOON);

    // WHEN more is spent and a later check runs in this process
    recordSpend(5, new Date(2026, 10, 30, 13, 0, 0));
    await checkDailySpendAlert(new Date(2026, 10, 30, 14, 0, 0));

    // AND a fresh process, with no memory of the alert, checks too
    resetDailySpendAlertForTesting();
    await checkDailySpendAlert(new Date(2026, 10, 30, 15, 0, 0));

    // THEN the day still has exactly one alert
    expect(spendAlerts()).toHaveLength(1);
  });

  test("alerts again on a new day", async () => {
    recordSpend(12, new Date(2026, 10, 30, 9, 0, 0));
    await checkDailySpendAlert(NOON);

    recordSpend(11, new Date(2026, 11, 1, 9, 0, 0));
    await checkDailySpendAlert(new Date(2026, 11, 1, 12, 0, 0));

    expect(
      spendAlerts()
        .map((alert) => alert.dedupeKey)
        .sort(),
    ).toEqual(["usage-daily-spend:2026-11-30", "usage-daily-spend:2026-12-01"]);
  });

  test("re-reads spend at most once per interval", async () => {
    // GIVEN a check under the threshold
    recordSpend(4, new Date(2026, 10, 30, 9, 0, 0));
    await checkDailySpendAlert(NOON);

    // WHEN the threshold is crossed but the next check comes too soon
    recordSpend(8, new Date(2026, 10, 30, 12, 0, 1));
    await checkDailySpendAlert(
      new Date(NOON.getTime() + DAILY_SPEND_CHECK_INTERVAL_MS - 1),
    );
    expect(spendAlerts()).toHaveLength(0);

    // THEN the first check after the interval alerts
    await checkDailySpendAlert(
      new Date(NOON.getTime() + DAILY_SPEND_CHECK_INTERVAL_MS),
    );
    expect(spendAlerts()).toHaveLength(1);
  });

  test("does nothing without a threshold", async () => {
    setConfig("notifications", { dailySpendAlertUsd: null });
    recordSpend(1_000, new Date(2026, 10, 30, 9, 0, 0));

    await checkDailySpendAlert(NOON);

    expect(spendAlerts()).toHaveLength(0);
  });
});
