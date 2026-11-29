import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useMemo, useState } from "react";
import { ComposerSettingsSurface } from "@/domains/chat/components/composer-settings-menu";
import {
  composerConfigurationFixture,
  modelProfileFixtures,
} from "@/domains/chat/components/composer-configuration.test-utils";
import { useConversationStore } from "@/stores/conversation-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { client as daemonClient } from "@/generated/daemon/client.gen";
import { stubClientFetch } from "@/lib/stub-client-fetch";

/**
 * The menu reads its mode selection from the real `useModelProfileSelection` hook
 * (the chrome — open state + send gate — rides the configuration prop). The
 * stories stub the daemon endpoints the hook fetches so the picker renders
 * from fixtures; the per-demo state knobs shape the stub's answers.
 */
const ASSISTANT_ID = "assistant-1";
const CONVERSATION_ID = "conv-1";

type DemoState = "ready" | "loading" | "legacy";

function stubDaemon(state: DemoState, manyModes: boolean) {
  const profiles = [
    ...modelProfileFixtures,
    ...(manyModes
      ? Array.from({ length: 3 }, (_, i) => ({
          name: `custom-${i}`,
          label: ["Research", "Creative", "Code"][i],
          description: [
            "Strong at synthesis. Slower, higher cost.",
            "Expressive writing.",
            "Built for coding.",
          ][i],
          provider: "anthropic" as const,
          model: "claude-fable-5",
          source: "user" as const,
        }))
      : []),
  ];
  const preferences = {
    favoriteModeIds: [] as string[],
    lastModeId: null as string | null,
    lastAutonomy: null as string | null,
  };
  return stubClientFetch(daemonClient, (request) => {
    const url = new URL(request.url);
    const { pathname, method } = {
      pathname: url.pathname,
      method: request.method,
    };
    if (pathname.endsWith("/healthz")) {
      return new Response(
        JSON.stringify({
          capabilities: {
            composerSettings: state !== "legacy",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (pathname.endsWith("/config") && method === "GET") {
      if (state === "loading") {
        return new Promise<Response>(() => {});
      }
      return new Response(
        JSON.stringify({
          llm: {
            profiles: Object.fromEntries(
              profiles.map(({ name, ...profile }) => [name, profile]),
            ),
            profileOrder: profiles.map((entry) => entry.name),
            activeProfile: "balanced",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (pathname.endsWith("/composer/settings")) {
      if (method === "GET") {
        return new Response(JSON.stringify({ preferences }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (method === "PATCH") {
        const body = request.body
          ? (JSON.parse(String(request.body)) as Partial<typeof preferences>)
          : {};
        Object.assign(preferences, body);
        return new Response(JSON.stringify({ preferences }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    if (pathname.endsWith("/inferenceprofile")) {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function SurfaceDemo({
  mobile = false,
}: {
  mobile?: boolean;
  manyModes?: boolean;
  state?: DemoState;
}) {
  const [open, setOpen] = useState(false);
  const configuration = useMemo(
    () => ({ ...composerConfigurationFixture(), open, setOpen }),
    [open],
  );
  return (
    <div className="flex min-h-screen flex-col justify-end bg-[var(--surface-base)] p-6">
      <div className="max-w-3xl rounded-[18px] border border-[var(--border-subtle)] bg-[var(--surface-lift)] p-4">
        <div className="h-16" />
        <div className="flex items-center gap-2">
          <ComposerSettingsSurface
            mobile={mobile}
            configuration={configuration}
            disabled={false}
            pickers={{
              camera: () => {},
              photos: () => {},
              files: () => setOpen(false),
            }}
          />
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: "Chat/ComposerSettingsMenu",
  component: SurfaceDemo,
  args: { manyModes: true },
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen" },
  beforeEach: (context) => {
    const { manyModes = false, state: demoState = "ready" } = (context.args ??
      {}) as { manyModes?: boolean; state?: DemoState };
    useResolvedAssistantStore.setState({ assistantId: ASSISTANT_ID });
    useConversationStore.getState().reset();
    useConversationStore.getState().setActiveConversationId(CONVERSATION_ID);
    return stubDaemon(demoState, manyModes);
  },
  play: async ({ canvasElement }) => openMenu(canvasElement),
} satisfies Meta<typeof SurfaceDemo>;
export default meta;
type Story = StoryObj<typeof meta>;

const page = (canvasElement: HTMLElement) =>
  within(canvasElement.ownerDocument.body);
async function openMenu(canvasElement: HTMLElement) {
  await userEvent.click(
    within(canvasElement).getByRole("button", {
      name: "Attachments and settings",
    }),
  );
}
async function expand(canvasElement: HTMLElement, name: "Autonomy" | "Model") {
  await openMenu(canvasElement);
  await userEvent.click(page(canvasElement).getByRole("button", { name }));
}
async function allModels(canvasElement: HTMLElement, mobile = false) {
  await expand(canvasElement, "Model");
  await userEvent.click(
    page(canvasElement).getByRole("button", {
      name: mobile ? /More/ : /All models \(/,
    }),
  );
}

export const Desktop: Story = {};
export const DesktopAutonomyExpanded: Story = {
  play: async ({ canvasElement }) => expand(canvasElement, "Autonomy"),
};
export const DesktopModelExpanded: Story = {
  play: async ({ canvasElement }) => expand(canvasElement, "Model"),
};
export const AllModes: Story = {
  name: "All Models",
  play: async ({ canvasElement }) => allModels(canvasElement),
};
export const Mobile: Story = {
  args: { mobile: true },
  globals: { viewport: { value: "sbMobile", isRotated: false } },
};
export const MobileAutonomyExpanded: Story = {
  ...Mobile,
  play: async ({ canvasElement }) => expand(canvasElement, "Autonomy"),
};
export const MobileModelExpanded: Story = {
  ...Mobile,
  play: async ({ canvasElement }) => expand(canvasElement, "Model"),
};
export const MobileAllModels: Story = {
  ...Mobile,
  play: async ({ canvasElement }) => {
    await expand(canvasElement, "Model");
    const body = page(canvasElement);
    const sheet = body.getByRole("dialog");
    await Promise.all(
      sheet
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished),
    );
    const before = sheet.getBoundingClientRect().height;
    await userEvent.click(body.getByRole("button", { name: /More/ }));
    await expect(
      Math.abs(sheet.getBoundingClientRect().height - before),
    ).toBeLessThanOrEqual(1);
    await expect(
      body.getByRole("region", { name: "All models" }),
    ).toBeVisible();
  },
};
export const NarrowMobile: Story = {
  ...MobileModelExpanded,
  globals: { viewport: { value: "sbNarrowPhone", isRotated: false } },
};
export const ModelProfileSelection: Story = {
  play: async ({ canvasElement }) => {
    await expand(canvasElement, "Model");
    const modes = within(
      page(canvasElement).getByRole("radiogroup", { name: "Model" }),
    );
    const order = modes
      .getAllByRole("radio")
      .map((button) => button.textContent);
    for (const name of ["Fast", "Budget", "Quality"]) {
      await userEvent.click(modes.getByRole("radio", { name }));
      await expect(
        modes.getAllByRole("radio").map((button) => button.textContent),
      ).toEqual(order);
    }
  },
};
export const CustomFavorite: Story = {
  play: async ({ canvasElement }) => {
    await allModels(canvasElement);
    await userEvent.click(
      page(canvasElement).getByRole("button", { name: /Research/ }),
    );
    await expect(
      page(canvasElement).getByRole("radio", { name: "Research" }),
    ).toHaveAttribute("aria-checked", "true");
  },
};
export const Loading: Story = { args: { state: "loading" } };
export const OlderAssistant: Story = { args: { state: "legacy" } };
export const DarkDesktop: Story = {};
export const LightDesktop: Story = {
  globals: { theme: "light" },
  ...DesktopModelExpanded,
};
export const PopoverInteraction: Story = {
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    const document = canvasElement.ownerDocument;
    const attach = page(canvasElement).getByRole("button", {
      name: "Attach files",
    });
    await expect(attach).toHaveFocus();
    await expect(document.documentElement).toHaveAttribute(
      "data-modality",
      "pointer",
    );
    const pointerShadow = getComputedStyle(attach).boxShadow;
    await userEvent.tab();
    await expect(
      page(canvasElement).getByRole("button", { name: "Autonomy" }),
    ).toHaveFocus();
    await userEvent.tab({ shift: true });
    await expect(attach).toHaveFocus();
    await expect(document.documentElement).toHaveAttribute(
      "data-modality",
      "keyboard",
    );
    await expect(getComputedStyle(attach).boxShadow).not.toBe(pointerShadow);
    await userEvent.keyboard("{Escape}");
    await openMenu(canvasElement);
    const reopenedAttach = page(canvasElement).getByRole("button", {
      name: "Attach files",
    });
    await expect(reopenedAttach).toHaveFocus();
    await expect(getComputedStyle(reopenedAttach).boxShadow).toBe(
      pointerShadow,
    );
  },
};
export const ClosedComposer: Story = {
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await userEvent.keyboard("{Escape}");
    const composer = within(canvasElement);
    await expect(composer.getAllByRole("button")).toHaveLength(1);
    await expect(
      composer.getByRole("button", { name: "Attachments and settings" }),
    ).toBeVisible();
  },
};
export const AttachmentShortcut: Story = {
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await userEvent.keyboard("{Control>}u{/Control}");
    await expect(
      page(canvasElement).queryByRole("button", { name: "Attach files" }),
    ).not.toBeInTheDocument();
  },
};
export const MobileClosedComposer: Story = {
  ...Mobile,
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await userEvent.click(
      page(canvasElement).getByRole("button", { name: "Close settings" }),
    );
    const composer = within(canvasElement);
    await expect(composer.getAllByRole("button")).toHaveLength(1);
    await expect(
      composer.getByRole("button", { name: "Attachments and settings" }),
    ).toBeVisible();
  },
};
export const HandsOff: Story = {
  play: async ({ canvasElement }) => {
    await expand(canvasElement, "Autonomy");
    const handsOff = page(canvasElement).getByRole("radio", {
      name: "Hands-off",
    });
    await userEvent.click(handsOff);
    await expect(handsOff).toHaveAttribute("aria-checked", "true");
  },
};
