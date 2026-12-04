import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type MouseEventHandler,
} from "react";
import {
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  Camera,
  Check,
  File,
  Image,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import {
  BottomSheet,
  Button,
  Collapsible,
  Popover,
  SegmentControl,
  ShortcutKeys,
  acceleratorToAriaKeyShortcuts,
} from "@mycadet/design-library";

import {
  isDispatchableProfile,
  type ProfilePickerEntry,
} from "@/assistant/profile-pickers";
import type { useComposerAttachmentPickers } from "@/domains/chat/components/chat-composer/use-composer-attachment-pickers";
import { type ComposerConfiguration } from "@/domains/chat/hooks/use-composer-configuration";
import {
  useModelProfileSelection,
  type ModelProfileSelection,
} from "@/domains/chat/hooks/use-model-profile-selection";
import { ComposerAutonomyGroup } from "@/domains/chat/components/composer-autonomy-group";
import { useProfileQuickAdd } from "@/components/profile-quick-add-provider";
import { useSupportsCompleteProfileSnapshots } from "@/lib/backwards-compat/complete-profile-snapshots";
import {
  isBuiltinModelProfile,
  modelProfileHint,
} from "@/domains/chat/utils/composer-configuration";
import { profilePickerLabel } from "@/assistant/profile-pickers";
import { useTouchMobile } from "@/hooks/use-touch-mobile";
import { useTranslation } from "@/i18n";

import "./composer-settings-menu.css";

const ATTACH_SHORTCUT = "CmdOrCtrl+U";

function modelHintTone(entry: ProfilePickerEntry | undefined) {
  return entry &&
    isBuiltinModelProfile(entry) &&
    ["quality-optimized", "cost-optimized"].includes(entry.name)
    ? "warning"
    : undefined;
}

/**
 * The all-models list's "new mode" button: closes the menu, opens the
 * profile quick add, and selects the created profile as the composer's
 * mode. Its own component so the quick-add hook mounts only when the list
 * (the only place the button exists) renders.
 */
function NewModeButton({
  selection,
  setOpen,
}: {
  selection: ModelProfileSelection;
  setOpen: (open: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const { openProfileQuickAdd } = useProfileQuickAdd();
  const newMode = useCallback(() => {
    setOpen(false);
    openProfileQuickAdd({
      existingNames: selection.allProfiles.map((entry) => entry.name),
      onCreated: (name) => void selection.selectModelProfile(name),
    });
  }, [selection, setOpen, openProfileQuickAdd]);
  return (
    <Button
      variant="ghost"
      className="composer-config-link"
      leftIcon={<Plus aria-hidden className="size-3.5" />}
      onClick={newMode}
      disabled={!selection.modelProfileReady}
    >
      {t("composerConfiguration.newModelProfile")}
    </Button>
  );
}

export function ComposerConfigurationContent({
  configuration,
  attachments,
  mobile,
}: {
  configuration: ComposerConfiguration;
  attachments: ReactNode;
  mobile: boolean;
}) {
  const { t } = useTranslation("chat");
  const requireOwnProviderAndModel = useSupportsCompleteProfileSnapshots();
  const selection = useModelProfileSelection();
  const [view, setView] = useState<"collapsed" | "autonomy" | "model" | "all">(
    "collapsed",
  );
  const [listHeight, setListHeight] = useState<number>();
  const contentRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const favorites = selection.favorites;
  const active = selection.profiles.find(
    (entry) => entry.name === selection.modelProfile,
  );
  const available = (entry: ProfilePickerEntry) =>
    selection.modelProfileReady &&
    isDispatchableProfile(entry, selection.allProfiles, {
      requireOwnProviderAndModel,
    });
  const back = () => {
    setView("model");
    requestAnimationFrame(() => moreRef.current?.focus());
  };
  const showAll = () => {
    setListHeight(contentRef.current?.getBoundingClientRect().height);
    setView("all");
  };
  const selectModelProfile = (name: string) => {
    void selection.selectModelProfile(name);
    if (view === "all") {
      back();
    }
  };
  useEffect(() => {
    if (view === "all") {
      backRef.current?.focus();
    }
  }, [view]);
  const moreButton = (
    <Button
      ref={moreRef}
      variant="ghost"
      className="composer-config-link composer-config-more"
      rightIcon={<ChevronRight aria-hidden className="size-3.5" />}
      onClick={showAll}
    >
      {t(
        mobile
          ? "composerConfiguration.more"
          : "composerConfiguration.allModelsLink",
        {
          count: mobile
            ? Math.max(0, selection.profiles.length - favorites.length)
            : selection.profiles.length,
        },
      )}
    </Button>
  );
  return (
    <div
      ref={contentRef}
      className="composer-config"
      data-mobile={mobile || undefined}
      data-view={view}
      style={mobile && view === "all" ? { height: listHeight } : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (view === "all") {
            back();
          } else {
            configuration.setOpen(false);
          }
        }
      }}
    >
      {view === "all" ? (
        <>
          <div className="composer-config-list-header">
            <Button
              ref={backRef}
              variant="ghost"
              className="composer-config-link"
              leftIcon={<ChevronLeft aria-hidden className="size-4" />}
              onClick={back}
            >
              {t("composerConfiguration.back")}
            </Button>
            <span className="composer-config-list-title">
              {t("composerConfiguration.allModelProfiles", {
                count: selection.profiles.length,
              })}
            </span>
            <NewModeButton
              selection={selection}
              setOpen={configuration.setOpen}
            />
          </div>
          <div
            className="composer-config-list"
            tabIndex={0}
            role="region"
            aria-label={t("composerConfiguration.allModelsList")}
          >
            {([true, false] as const).map((builtin) => {
              const entries = selection.profiles.filter(
                (entry) => isBuiltinModelProfile(entry) === builtin,
              );
              if (!entries.length) {
                return null;
              }
              return (
                <section
                  key={String(builtin)}
                  aria-label={t(
                    builtin
                      ? "composerConfiguration.builtIn"
                      : "composerConfiguration.yours",
                  )}
                >
                  <div className="composer-config-list-section">
                    {t(
                      builtin
                        ? "composerConfiguration.builtIn"
                        : "composerConfiguration.yours",
                    )}
                  </div>
                  {entries.map((entry) => (
                    <Button
                      key={entry.name}
                      variant="ghost"
                      className="composer-config-model-row"
                      disabled={!available(entry)}
                      onClick={() => selectModelProfile(entry.name)}
                      aria-pressed={selection.modelProfile === entry.name}
                      data-selected={
                        selection.modelProfile === entry.name || undefined
                      }
                    >
                      <span className="min-w-0 flex-1">
                        <span className="composer-config-model-name">
                          {profilePickerLabel(entry)}
                        </span>
                        <span
                          className="composer-config-model-description"
                          data-tone={modelHintTone(entry)}
                        >
                          {modelProfileHint(entry)}
                        </span>
                      </span>
                      <span className="size-[18px] shrink-0">
                        {selection.modelProfile === entry.name && (
                          <Check
                            aria-hidden
                            className="composer-config-check size-[18px]"
                          />
                        )}
                      </span>
                    </Button>
                  ))}
                </section>
              );
            })}
            {!selection.profiles.length && (
              <p className="composer-config-hint">
                {t("composerConfiguration.noModelProfiles")}
              </p>
            )}
          </div>
        </>
      ) : (
        <>
          {attachments}
          <div className="composer-config-divider" />
          <Collapsible.Root
            type="single"
            collapsible
            value={view === "collapsed" ? "" : view}
            onValueChange={(value) =>
              setView(
                value === "autonomy" || value === "model" ? value : "collapsed",
              )
            }
            className="composer-config-groups"
          >
            <ComposerAutonomyGroup
              mobile={mobile}
              expanded={view === "autonomy"}
            />
            <Collapsible.Item value="model" className="composer-config-group">
              <div className="composer-config-model-header">
                <Collapsible.Trigger
                  className="composer-config-summary"
                  aria-label={t("composerConfiguration.modelProfileTitle")}
                >
                  <span className="composer-config-icon">
                    <Sparkles aria-hidden className="size-[18px]" />
                  </span>
                  <span className="composer-config-summary-text">
                    <span className="composer-config-summary-title">
                      {t("composerConfiguration.modelProfileTitle")}
                      <span className="composer-config-summary-suffix">
                        {" "}
                        ·{" "}
                        {active
                          ? profilePickerLabel(active)
                          : t("composerConfiguration.loading")}
                      </span>
                    </span>
                    {view !== "model" && (
                      <span
                        className="composer-config-summary-hint"
                        data-tone={modelHintTone(active)}
                      >
                        {active
                          ? modelProfileHint(active)
                          : t("composerConfiguration.loading")}
                      </span>
                    )}
                  </span>
                  <ChevronDown
                    aria-hidden
                    className="composer-config-chevron"
                  />
                </Collapsible.Trigger>
                {!mobile && view === "model" && moreButton}
              </div>
              <Collapsible.Content>
                <div className="composer-config-expanded">
                  <div
                    className={
                      mobile ? "composer-config-model-grid" : undefined
                    }
                  >
                    <SegmentControl
                      ariaLabel={t("composerConfiguration.modelProfileTitle")}
                      className={
                        mobile
                          ? "composer-config-model-cards"
                          : "composer-config-segments"
                      }
                      items={favorites.map((entry) => ({
                        value: entry.name,
                        label: profilePickerLabel(entry),
                        disabled: !available(entry),
                      }))}
                      value={selection.modelProfile}
                      onChange={selectModelProfile}
                    />
                    {mobile && moreButton}
                  </div>
                  <p
                    className="composer-config-hint"
                    data-tone={modelHintTone(active)}
                    aria-live="polite"
                  >
                    {active
                      ? modelProfileHint(active)
                      : t("composerConfiguration.loading")}
                  </p>
                </div>
              </Collapsible.Content>
            </Collapsible.Item>
          </Collapsible.Root>
          {!selection.preferencesAvailable && (
            <p className="composer-config-hint composer-config-notice">
              {t(
                selection.supportsPreferences
                  ? "composerConfiguration.preferencesUnavailable"
                  : "composerConfiguration.updateRequired",
              )}
            </p>
          )}
        </>
      )}
    </div>
  );
}

interface ComposerSettingsMenuProps {
  configuration: ComposerConfiguration;
  pickers: Pick<
    ReturnType<typeof useComposerAttachmentPickers>,
    "camera" | "photos" | "files"
  >;
  disabled: boolean;
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
}

export function ComposerSettingsMenu(props: ComposerSettingsMenuProps) {
  const mobile = useTouchMobile();
  return <ComposerSettingsSurface {...props} mobile={mobile} />;
}

export function ComposerSettingsSurface({
  configuration,
  pickers,
  disabled,
  onMouseDown,
  mobile,
}: ComposerSettingsMenuProps & { mobile: boolean }) {
  const { t } = useTranslation("chat");
  const attachments = (
    <ComposerAttachmentActions mobile={mobile} pickers={pickers} />
  );
  const content = (
    <ComposerConfigurationContent
      configuration={configuration}
      attachments={attachments}
      mobile={mobile}
    />
  );
  const Root = mobile ? BottomSheet.Root : Popover.Root;
  return (
    <Root open={configuration.open} onOpenChange={configuration.setOpen}>
      <ComposerSettingsTrigger
        mobile={mobile}
        configuration={configuration}
        disabled={disabled}
        onMouseDown={onMouseDown}
      />
      {mobile ? (
        <>
          <BottomSheet.Content
            onEscapeKeyDown={(event) => event.preventDefault()}
            aria-describedby={undefined}
            padded={false}
            overlayClassName="bg-black/45"
            className="composer-config-theme composer-config-sheet"
          >
            <span aria-hidden="true" className="composer-config-grabber" />
            <BottomSheet.Header className="composer-config-sheet-header">
              <BottomSheet.Title className="composer-config-sheet-title">
                {t("composerConfiguration.title")}
              </BottomSheet.Title>
              <BottomSheet.Close
                aria-label={t("composerConfiguration.close")}
                className="flex size-11 items-center justify-center"
              >
                <X className="size-4" />
              </BottomSheet.Close>
            </BottomSheet.Header>
            {content}
          </BottomSheet.Content>
        </>
      ) : (
        <Popover.Content
          onEscapeKeyDown={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (
              !disabled &&
              !event.defaultPrevented &&
              !event.repeat &&
              !event.altKey &&
              !event.shiftKey &&
              (event.metaKey || event.ctrlKey) &&
              event.key.toLowerCase() === "u"
            ) {
              event.preventDefault();
              pickers.files();
            }
          }}
          aria-label={t("composerConfiguration.title")}
          side="top"
          align="start"
          sideOffset={12}
          collisionPadding={12}
          className="composer-config-theme composer-config-popover motion-reduce:animate-none"
        >
          {content}
        </Popover.Content>
      )}
    </Root>
  );
}

function ComposerSettingsTrigger({
  mobile,
  configuration,
  disabled,
  onMouseDown,
}: {
  mobile: boolean;
  configuration: ComposerConfiguration;
  disabled: boolean;
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
}) {
  const { t } = useTranslation("chat");
  const trigger = (
    <Button
      variant="ghost"
      className="shrink-0 touch-mobile:[--vbtn-fg:var(--content-tertiary)]"
      disabled={disabled}
      onMouseDown={onMouseDown}
      iconOnly={<Plus />}
      aria-label={t("composerConfiguration.title")}
      aria-expanded={configuration.open}
    />
  );
  return mobile ? (
    <BottomSheet.Trigger asChild>{trigger}</BottomSheet.Trigger>
  ) : (
    <Popover.Trigger asChild>{trigger}</Popover.Trigger>
  );
}

export function ComposerAttachmentActions({
  mobile,
  pickers,
}: {
  mobile: boolean;
  pickers: Pick<
    ReturnType<typeof useComposerAttachmentPickers>,
    "camera" | "photos" | "files"
  >;
}) {
  const { t } = useTranslation("chat");
  return mobile ? (
    <div className="grid grid-cols-3 gap-2">
      {[
        {
          icon: Camera,
          label: "composerConfiguration.camera" as const,
          action: pickers.camera,
        },
        {
          icon: Image,
          label: "composerConfiguration.photos" as const,
          action: pickers.photos,
        },
        {
          icon: File,
          label: "composerConfiguration.files" as const,
          action: pickers.files,
        },
      ].map(({ icon: Icon, label, action }) => (
        <Button
          key={label}
          variant="ghost"
          className="composer-config-attachment-tile"
          onClick={action}
        >
          <Icon className="size-5" />
          <span>{t(label)}</span>
        </Button>
      ))}
    </div>
  ) : (
    <Button
      variant="ghost"
      className="composer-config-attach"
      onClick={pickers.files}
      aria-keyshortcuts={acceleratorToAriaKeyShortcuts(ATTACH_SHORTCUT)}
    >
      <span className="composer-config-icon">
        <Paperclip aria-hidden className="size-[17px]" />
      </span>
      <span className="flex-1 text-left">
        {t("composerConfiguration.attach")}
      </span>
      <ShortcutKeys
        accelerator={ATTACH_SHORTCUT}
        variant="inline"
        aria-hidden
        className="text-[color:var(--content-secondary)] pointer-coarse:hidden"
      />
    </Button>
  );
}
