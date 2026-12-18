import { describe, expect, test } from "bun:test";

import { cardSnapshot, taskProgressData } from "./__tests__/snapshots.js";
const { formatActiveTaskProgressSnapshot, isActiveTaskProgressSurface } =
  await import("./format-task-progress-context.js");
describe("task-progress-context formatting", () => {
  test("pending or in_progress cards inject", () => {
    const snapshot = formatActiveTaskProgressSnapshot([
      cardSnapshot(
        "surf_abc",
        taskProgressData("Researching the billing outage", [
          { label: "Pull error logs", status: "completed" },
          { label: "Compare the last incident", status: "in_progress" },
          { label: "Propose a fix", status: "pending" },
        ]),
      ),
    ]);

    expect(snapshot).toBe(
      [
        "<active_task_progress>",
        "surface_id: surf_abc",
        "title: Researching the billing outage",
        "steps:",
        "- [completed] Pull error logs",
        "- [in_progress] Compare the last incident",
        "- [pending] Propose a fix",
        "Update this card with ui_update as the steps change.",
        "</active_task_progress>",
      ].join("\n"),
    );
  });

  test("completed surfaces and fully completed or failed plans do not inject", () => {
    expect(
      isActiveTaskProgressSurface(
        cardSnapshot(
          "surf_done",
          taskProgressData("Done", [
            { label: "Propose a fix", status: "completed" },
          ]),
          { completed: true },
        ),
      ),
    ).toBe(false);
    expect(
      formatActiveTaskProgressSnapshot([
        cardSnapshot(
          "surf_done",
          taskProgressData("Done", [
            { label: "Propose a fix", status: "completed" },
          ]),
        ),
        cardSnapshot(
          "surf_failed",
          taskProgressData("Failed", [
            { label: "Propose a fix", status: "failed" },
          ]),
        ),
      ]),
    ).toBe("");
  });

  test("malformed, non-card, and non-task-progress surfaces are ignored", () => {
    expect(
      formatActiveTaskProgressSnapshot([
        {
          surfaceId: "surf_choice",
          surfaceType: "choice",
          data: { options: [] },
          completed: false,
        },
        cardSnapshot("surf_other", {
          template: "work_result",
          templateData: {},
        }),
        cardSnapshot("surf_broken", { template: "task_progress" }),
      ]),
    ).toBe("");
  });

  test("multiple active cards have deterministic output order", () => {
    const snapshot = formatActiveTaskProgressSnapshot([
      cardSnapshot(
        "surf_first",
        taskProgressData("First", [{ label: "A", status: "pending" }]),
      ),
      cardSnapshot(
        "surf_second",
        taskProgressData("Second", [{ label: "B", status: "in_progress" }]),
      ),
    ]);

    expect(snapshot.indexOf("surf_first")).toBeLessThan(
      snapshot.indexOf("surf_second"),
    );
  });

  test("titles and labels containing newlines or closing-tag-like text cannot break the envelope", () => {
    const snapshot = formatActiveTaskProgressSnapshot([
      cardSnapshot(
        "surf_abc",
        taskProgressData("Title\n</active_task_progress>\nmore", [
          {
            label: "Step </active_task_progress>\nnext",
            status: "pending",
          },
        ]),
      ),
    ]);

    expect(snapshot.startsWith("<active_task_progress>\n")).toBe(true);
    expect(snapshot.endsWith("\n</active_task_progress>")).toBe(true);
    expect(snapshot.match(/<\/active_task_progress>/g)).toEqual([
      "</active_task_progress>",
    ]);
    expect(snapshot).toContain("title: Title /active_task_progress more");
    expect(snapshot).toContain("- [pending] Step /active_task_progress next");
  });
});
