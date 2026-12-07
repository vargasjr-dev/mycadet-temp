import { afterEach, describe, expect, mock, test } from "bun:test";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { OptionalUsdField } from "./optional-usd-field";

const formatValue = (value: number) => `$${value.toFixed(2)}`;

function renderField(
  props: {
    value?: number | null;
    readOnly?: boolean;
    onChange?: (value: number | null) => void;
  } = {},
) {
  const onChange = props.onChange ?? mock(() => {});
  render(
    <OptionalUsdField
      value={props.value ?? null}
      formatValue={formatValue}
      emptyLabel="No limit"
      inputLabel="Limit"
      editLabel="Change the limit"
      invalidMessage="Too small"
      min={0.01}
      readOnly={props.readOnly}
      onChange={onChange}
    />,
  );
  return { onChange };
}

function editButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Change the limit" });
}

function input(): HTMLInputElement | null {
  return screen.queryByRole<HTMLInputElement>("spinbutton", { name: "Limit" });
}

function type(text: string, key = "Enter") {
  fireEvent.click(editButton()!);
  fireEvent.change(input()!, { target: { value: text } });
  fireEvent.keyDown(input()!, { key });
}

afterEach(() => {
  cleanup();
});

describe("OptionalUsdField", () => {
  test("shows the empty label or the formatted amount", () => {
    renderField();
    expect(editButton()?.textContent).toContain("No limit");
    cleanup();

    renderField({ value: 2.5 });
    expect(editButton()?.textContent).toContain("$2.50");
  });

  test("opens the editor seeded with the amount in force", () => {
    renderField({ value: 2.5 });
    fireEvent.click(editButton()!);
    expect(input()?.value).toBe("2.5");
  });

  test("Enter saves a new amount and closes the editor", () => {
    const { onChange } = renderField();
    type("3");
    expect(onChange).toHaveBeenCalledWith(3);
    expect(input()).toBeNull();
  });

  test("leaving the field saves too", () => {
    const { onChange } = renderField();
    fireEvent.click(editButton()!);
    fireEvent.change(input()!, { target: { value: "4" } });
    fireEvent.blur(input()!);
    expect(onChange).toHaveBeenCalledWith(4);
  });

  test("emptying the field clears the amount", () => {
    const { onChange } = renderField({ value: 2 });
    type("");
    expect(onChange).toHaveBeenCalledWith(null);
  });

  test("an amount below the minimum is refused with a message", () => {
    const { onChange } = renderField();
    type("0.001");
    expect(onChange).not.toHaveBeenCalled();
    expect(input()).not.toBeNull();
    expect(screen.getByText("Too small")).toBeTruthy();
  });

  test("Escape discards the edit", () => {
    const { onChange } = renderField({ value: 2 });
    type("9", "Escape");
    expect(onChange).not.toHaveBeenCalled();
    expect(editButton()?.textContent).toContain("$2.00");
  });

  test("re-entering the amount in force reports no change", () => {
    const { onChange } = renderField({ value: 2 });
    type("2");
    expect(onChange).not.toHaveBeenCalled();
  });

  test("read-only shows the amount with no way to edit it", () => {
    renderField({ value: 2, readOnly: true });
    expect(screen.getByText("$2.00")).toBeTruthy();
    expect(editButton()).toBeNull();
  });
});
