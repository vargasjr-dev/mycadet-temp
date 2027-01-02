import definitions from "./actions.json" with { type: "json" };

const actions = new Map(Object.entries(definitions));
export function desktopAction(action: string) {
  return actions.get(action);
}

export function clickWireName(kind: unknown) {
  if (kind === "double") {
    return "computer_use_double_click";
  }
  if (kind === "right") {
    return "computer_use_right_click";
  }
  return "computer_use_click";
}
