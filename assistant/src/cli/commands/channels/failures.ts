/**
 * `assistant channels failures` and `assistant channels retry`: the messages
 * the assistant gave up on, and the way to try them again.
 *
 * A channel message that keeps failing stops being retried within minutes.
 * Its row stays, with the stage that failed and the last error, and can be put
 * back in the queue the daemon's retry sweep reads.
 */

import type { Command } from "commander";

import type { DeadLetterEvent } from "../../../persistence/delivery-status.js";
import { subcommand } from "../../lib/cli-command-help.js";
import { log } from "../../logger.js";
import { shouldOutputJson, writeError, writeOutput } from "../../output.js";
import { parseDuration } from "../../utils/parse-duration.js";

/**
 * How far back `retry --all` reaches unless told otherwise. A retried message
 * gets a real reply, and one sent days late can confuse more than it helps.
 */
const DEFAULT_RETRY_ALL_WINDOW = "24h";

interface FailureFilterOptions {
  channel?: string;
  since?: string;
}

/** The matching failures, or undefined once a bad filter has been reported. */
function filterFailures(
  cmd: Command,
  events: DeadLetterEvent[],
  { channel, since }: FailureFilterOptions,
): DeadLetterEvent[] | undefined {
  let cutoff = 0;
  if (since !== undefined) {
    try {
      cutoff = Date.now() - parseDuration(since) * 1000;
    } catch {
      writeError(cmd, `--since must be a duration such as 30m, 6h, or 48h.`);
      process.exitCode = 1;
      return undefined;
    }
  }
  return events.filter(
    (event) =>
      event.createdAt >= cutoff &&
      (channel === undefined || event.sourceChannel === channel),
  );
}

function renderFailure(event: DeadLetterEvent): void {
  const [what, attempts] =
    event.stage === "processing"
      ? ["message not processed", event.processingAttempts]
      : ["reply not delivered", event.deliveryAttempts];
  log.info(
    `${event.id}  ${new Date(event.createdAt).toISOString()}  ${event.sourceChannel}`,
  );
  log.info(
    `  ${what} after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}${event.replayable ? "" : " (cannot be retried)"}`,
  );
  log.info(`  conversation: ${event.conversationId}`);
  if (event.lastProcessingError) {
    log.info(`  error: ${event.lastProcessingError.replace(/\s+/g, " ")}`);
  }
}

export function registerChannelsFailuresCommand(channels: Command): void {
  subcommand(channels, "failures").action(
    async (opts: FailureFilterOptions, cmd: Command) => {
      const { getDeadLetterEvents } =
        await import("../../../persistence/delivery-status.js");
      const events = filterFailures(cmd, getDeadLetterEvents(), opts);
      if (!events) {
        return;
      }
      if (shouldOutputJson(cmd)) {
        writeOutput(cmd, { events });
        return;
      }
      if (events.length === 0) {
        log.info("No failed channel messages.");
        return;
      }
      for (const event of events) {
        renderFailure(event);
      }
      log.info("");
      log.info("Retry with: assistant channels retry <id...>");
    },
  );
}

export function registerChannelsRetryCommand(channels: Command): void {
  subcommand(channels, "retry").action(
    async (
      ids: string[],
      opts: FailureFilterOptions & { all?: boolean },
      cmd: Command,
    ) => {
      const filtered = opts.channel !== undefined || opts.since !== undefined;
      if (opts.all ? ids.length > 0 : ids.length === 0 || filtered) {
        writeError(
          cmd,
          "Name the messages to retry, or use --all (optionally with --channel and --since).",
        );
        process.exitCode = 1;
        return;
      }

      const { getDeadLetterEvents, replayDeadLetters } =
        await import("../../../persistence/delivery-status.js");
      const failures = getDeadLetterEvents();

      let selected: DeadLetterEvent[];
      if (opts.all) {
        const matching = filterFailures(cmd, failures, {
          channel: opts.channel,
          since: opts.since ?? DEFAULT_RETRY_ALL_WINDOW,
        });
        if (!matching) {
          return;
        }
        selected = matching.filter((event) => event.replayable);
      } else {
        selected = failures.filter((event) => ids.includes(event.id));
        const retryable = new Set(
          selected.filter((event) => event.replayable).map(({ id }) => id),
        );
        const refused = ids.filter((id) => !retryable.has(id));
        if (refused.length > 0) {
          writeError(
            cmd,
            `Not a failed message that can be retried: ${refused.join(", ")}. Nothing was retried. See 'assistant channels failures'.`,
          );
          process.exitCode = 1;
          return;
        }
      }

      const queued = replayDeadLetters(selected.map(({ id }) => id));
      if (shouldOutputJson(cmd)) {
        writeOutput(cmd, { queued });
      } else if (queued === 0) {
        log.info("No failed channel messages to retry.");
      } else {
        log.info(
          `Queued ${queued} ${queued === 1 ? "message" : "messages"} for retry. The next attempt starts within about 30 seconds; a message that fails for good again returns to 'assistant channels failures'.`,
        );
      }
    },
  );
}
