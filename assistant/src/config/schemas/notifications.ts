import { z } from "zod";

export const NotificationsConfigSchema = z
  .object({
    newMessageEnabled: z
      .boolean()
      .default(true)
      .describe(
        "Allow ordinary chat-reply alerts. Does not change unread state or action-required alerts.",
      ),
    dailySpendAlertUsd: z
      .number({ error: "notifications.dailySpendAlertUsd must be a number" })
      .positive("notifications.dailySpendAlertUsd must be a positive number")
      .nullable()
      .default(null)
      .describe(
        "Send one alert a day when that day's estimated AI model spending, across conversations, schedules, the heartbeat, and background work, passes this many US dollars. Set to null for no alert.",
      ),
  })
  .describe(
    "Notification delivery configuration. Model selection lives under llm.callSites.notificationDecision and llm.callSites.preferenceExtraction.",
  );
