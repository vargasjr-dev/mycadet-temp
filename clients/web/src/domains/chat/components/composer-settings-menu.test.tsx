import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  ComposerConfigurationContent,
  ComposerSettingsSurface,
} from "@/domains/chat/components/composer-settings-menu";
import {
  composerConfigurationFixture,
  composerModelProfileSelectionFixture,
  modelProfileFixtures,
} from "@/domains/chat/components/composer-configuration.test-utils";

// The menu invokes the quick-add hook directly (the newMode unwind), so the
// tests observe the flow through the hook's mock rather than a spied
// configuration field. The autonomy and mode selection flows do the same
// through their hooks — mocked at module scope with a shared fixture the
// per-test cases can mutate (the content component reads the mode selection
// from useModelProfileSelection, not from the configuration prop).
interface QuickAddInvite {
  existingNames: string[];
  onCreated: (name: string) => void;
}
const openProfileQuickAdd = mock<(invite: QuickAddInvite) => void>(() => {});
mock.module("@/components/profile-quick-add-provider", () => ({
  useProfileQuickAdd: () => ({ openProfileQuickAdd }),
}));
const selectAutonomy = mock<(value: string) => Promise<boolean>>(
  async () => true,
);
mock.module("@/domains/chat/hooks/use-autonomy-selection", () => ({
  useAutonomySelection: () => ({
    autonomy: "medium",
    autonomyReady: true,
    selectAutonomy,
  }),
}));
const selectModelProfile = mock<(value: string) => Promise<boolean>>(async () => true);
const modelProfileSelection = composerModelProfileSelectionFixture();
mock.module("@/domains/chat/hooks/use-model-profile-selection", () => ({
  useModelProfileSelection: () => ({
    ...modelProfileSelection,
    selectModelProfile,
  }),
}));

afterEach(() => {
  cleanup();
  openProfileQuickAdd.mockClear();
  selectAutonomy.mockClear();
  selectModelProfile.mockClear();
  modelProfileSelection.modelProfile = "balanced";
  modelProfileSelection.modelProfileReady = true;
  modelProfileSelection.profiles = modelProfileFixtures;
  modelProfileSelection.allProfiles = modelProfileFixtures;
  modelProfileSelection.preferencesAvailable = true;
  modelProfileSelection.supportsPreferences = true;
});
describe("composer configuration menu", () => {
  test.each(["ctrlKey", "metaKey"])(
    "the advertised attachment shortcut opens the picker (%s)",
    (modifier) => {
      const files = mock(() => {});
      render(
        <ComposerSettingsSurface
          configuration={composerConfigurationFixture()}
          mobile={false}
          disabled={false}
          pickers={{ files, camera: () => {}, photos: () => {} }}
        />,
      );
      const attach = screen.getByRole("button", { name: "Attach files" });
      expect(fireEvent.keyDown(attach, { key: "u", [modifier]: true })).toBe(
        false,
      );
      expect(files).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(attach, { key: "u", [modifier]: true, shiftKey: true });
      fireEvent.keyDown(attach, { key: "u", [modifier]: true, repeat: true });
      fireEvent.keyDown(window, { key: "u", [modifier]: true });
      expect(files).toHaveBeenCalledTimes(1);
    },
  );
  test.each([false, true])(
    "groups start collapsed and expand one at a time (mobile: %s)",
    (mobile) => {
      render(
        <ComposerConfigurationContent
          configuration={composerConfigurationFixture()}
          mobile={mobile}
          attachments={null}
        />,
      );
      expect(screen.queryByRole("radiogroup")).toBeNull();
      const autonomy = screen.getByRole("button", {
        name: "Autonomy",
      });
      const model = screen.getByRole("button", { name: "Model" });
      expect(autonomy.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(autonomy);
      expect(screen.getByRole("radiogroup", { name: "Autonomy" })).toBeTruthy();
      fireEvent.click(model);
      expect(autonomy.getAttribute("aria-expanded")).toBe("false");
      expect(screen.getByRole("radiogroup", { name: "Model" })).toBeTruthy();
      fireEvent.click(model);
      expect(model.getAttribute("aria-expanded")).toBe("false");
    },
  );
  test.each([false, true])(
    "Hands-off selects immediately (mobile: %s)",
    (mobile) => {
      render(
        <ComposerConfigurationContent
          configuration={composerConfigurationFixture()}
          mobile={mobile}
          attachments={null}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Autonomy" }));
      fireEvent.click(screen.getByRole("radio", { name: "Hands-off" }));
      expect(selectAutonomy).toHaveBeenCalledWith("high");
      expect(selectAutonomy).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByRole("button", { name: "Use Hands-off" }),
      ).toBeNull();
    },
  );
  test("All models groups custom profiles and reuses the creation action", () => {
    const customs = [1, 2, 3].map((i) => ({
      name: `custom-${i}`,
      label: `Custom ${i}`,
      provider: "anthropic" as const,
      model: "claude-fable-5",
    }));
    modelProfileSelection.profiles = [...modelProfileFixtures, ...customs];
    modelProfileSelection.allProfiles = [...modelProfileFixtures, ...customs];
    render(
      <ComposerConfigurationContent
        configuration={composerConfigurationFixture()}
        mobile
        attachments={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "More (4)" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("region", { name: "Custom" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    expect(openProfileQuickAdd).toHaveBeenCalledTimes(1);
    const invite = openProfileQuickAdd.mock.calls[0]?.[0];
    expect(invite?.existingNames).toContain("custom-1");
    invite?.onCreated("custom-1");
    expect(selectModelProfile).toHaveBeenCalledWith("custom-1");
  });
  test("Escape from All models returns to the group before closing the menu", () => {
    const setOpen = mock(() => {});
    render(
      <ComposerConfigurationContent
        configuration={{ ...composerConfigurationFixture(), setOpen }}
        mobile={false}
        attachments={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "All models (6)" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Back" }), {
      key: "Escape",
    });
    expect(screen.getByRole("radiogroup", { name: "Model" })).toBeTruthy();
    expect(setOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Model" }), {
      key: "Escape",
    });
    expect(setOpen).toHaveBeenCalledWith(false);
  });
  test("legacy preferences explain the update without a visibility toggle", () => {
    modelProfileSelection.preferencesAvailable = false;
    modelProfileSelection.supportsPreferences = false;
    render(
      <ComposerConfigurationContent
        configuration={composerConfigurationFixture()}
        mobile={false}
        attachments={null}
      />,
    );
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText(/Update your assistant/)).toBeTruthy();
  });
});
