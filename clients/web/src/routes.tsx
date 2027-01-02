import {
  createBrowserRouter,
  Navigate,
  useNavigate,
  useSearchParams,
} from "react-router";
import { useEffect } from "react";

import { RootLayout } from "@/root-layout";
import { ChatLayout } from "@/domains/chat/chat-layout";
import { ChatPage } from "@/domains/chat/chat-page";
import { NotificationsBell } from "@/domains/notifications/components/notifications-bell";
import { NotFound } from "@/components/not-found";
import { RouteErrorBoundary } from "@/components/route-error-boundary";
import { RootHydrateFallback } from "@/components/root-hydrate-fallback";
import { navigateToNewConversation } from "@/utils/conversation-navigation";

import {
  BUNDLE_BASE_NAME,
  CONVERSATION_APP_SEGMENT,
  routes,
} from "@/utils/routes";

function FloatingHydrateFallback() {
  return null;
}

function McpSettingsRedirect() {
  return <Navigate to={`${routes.settings.integrations}?tab=mcp`} replace />;
}

function NewConversationRoute() {
  const navigate = useNavigate();
  useEffect(() => {
    navigateToNewConversation(navigate, { silent: true });
  }, [navigate]);
  return null;
}

/**
 * Forwards legacy `/assistant/settings/advanced` deep links to Settings → Debug,
 * which hosts the General, Terminal, and Archive tabs. The query string is
 * preserved so `?tab=terminal` lands on the matching in-page tab; a stale
 * `?tab=doctor` falls back to General (the Doctor moved to the account
 * area's `/account/doctor`).
 */
function AdvancedSettingsRedirect() {
  const [searchParams] = useSearchParams();
  const qs = searchParams.toString();
  return (
    <Navigate to={`${routes.settings.debug}${qs ? `?${qs}` : ""}`} replace />
  );
}

/**
 * ChatLayout with its cross-domain header chrome injected. The bell is in the notifications
 * domain, the suggestions pill is activation
 * domain, and the layout is chat domain, so the composition happens here at
 * the route level and no domain imports another (see STYLE_GUIDE.md, Shared UI
 * components).
 *
 * The accessory is restated in the mobile drawer's glyph row, so it rides
 * the layout's dedicated accessory slot.
 */
function ChatLayoutRoute() {
  return (
    <>
      <ChatLayout topBarAccessory={<NotificationsBell />} />
    </>
  );
}

function ActivityRedirect() {
  const [params] = useSearchParams();
  return (
    <Navigate
      to={{ pathname: routes.settings.activity, search: params.toString() }}
      replace
    />
  );
}

export const routeTree = [
  { path: "/settings/activity", Component: ActivityRedirect },
  { path: "/settings/monitoring", Component: ActivityRedirect },
  {
    path: "/assistant/bundle/confirm",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/bundle-confirm-page").then(
          (m) => m.BundleConfirmPage,
        ),
    },
  },

  {
    path: "/assistant/credentials/enter",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    lazy: {
      Component: () =>
        import("@/domains/credential-requests/credential-entry-page").then(
          (m) => m.CredentialEntryPage,
        ),
    },
  },

  {
    path: "/assistant/theme-stage/:view",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/theme-stage-page").then((m) => m.ThemeStagePage),
    },
  },

  {
    path: "/assistant/quick-input",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/quick-input-page").then((m) => m.QuickInputPage),
    },
  },

  {
    path: "/assistant/floating/command-palette",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/command-palette/command-palette-window-page").then(
          (m) => m.CommandPaletteWindowPage,
        ),
    },
  },

  {
    path: "/assistant/floating/permission-guide",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/permission-guide-page").then(
          (m) => m.PermissionGuidePage,
        ),
    },
  },

  // Companion surface: the always-present floating avatar, rendered inside a
  // transparent Electron canvas that never resizes (LUM-3086). Standalone like
  // the dictation overlay, outside auth middleware and RootLayout, so it paints
  // as soon as the window opens.
  {
    path: "/assistant/floating/companion",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/companion-surface-page").then(
          (m) => m.CompanionSurfacePage,
        ),
    },
  },

  // The frame around a screen share: a display, or the window
  // the user picked. Its own click-through window the size of that surface,
  // opened, moved and closed by the shell with the session; standalone for
  // the reason the companion surface is.
  {
    path: "/assistant/floating/companion-watch-frame",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/companion-watch-frame-page").then(
          (m) => m.CompanionWatchFramePage,
        ),
    },
  },
  // The four edges a call's bar can be dropped on, shown over the display
  // while the bar is being dragged mid-call. Its own click-through window the
  // size of the work area, opened and closed by the shell with the drag;
  // standalone for the reason the frame is.
  {
    path: "/assistant/floating/companion-dock-zones",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/companion-dock-zones-page").then(
          (m) => m.CompanionDockZonesPage,
        ),
    },
  },
  // The popover beside the companion: an approval, a card, a link or an image
  // the assistant needs the user to see while they are away from the app's
  // window. Its own window sized to the card, opened and placed by the shell;
  // standalone for the reason the surface is.
  {
    path: "/assistant/floating/companion-popover",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/companion-popover-page").then(
          (m) => m.CompanionPopoverPage,
        ),
    },
  },
  // The frame's old URL. A shell that predates the rename still opens it,
  // and a renderer newer than its shell has to draw the frame there rather
  // than a not-found page over the desktop. Remove once no shipped shell
  // opens it.
  {
    path: "/assistant/floating/companion-watch-glow",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/companion-watch-frame-page").then(
          (m) => m.CompanionWatchFramePage,
        ),
    },
  },

  {
    path: "/assistant/floating/dictation-overlay",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/dictation-overlay-page").then(
          (m) => m.DictationOverlayPage,
        ),
    },
  },
  // Legacy direct path retained so old dev windows do not blank during
  // rolling Electron/web updates.
  {
    path: "/assistant/dictation-overlay",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: FloatingHydrateFallback,
    lazy: {
      Component: () =>
        import("@/components/dictation-overlay-page").then(
          (m) => m.DictationOverlayPage,
        ),
    },
  },

  {
    path: "/assistant",
    ErrorBoundary: RouteErrorBoundary,
    HydrateFallback: RootHydrateFallback,
    Component: RootLayout,
    children: [
      {
        ErrorBoundary: RouteErrorBoundary,
        children: [
          {
            children: [
              {
                path: "settings",
                lazy: {
                  Component: () =>
                    import("@/domains/settings/settings-layout").then(
                      (m) => m.SettingsLayout,
                    ),
                },
                children: [
                  {
                    index: true,
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/general-page").then(
                          (m) => m.GeneralPage,
                        ),
                    },
                  },
                  {
                    path: "general",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/general-page").then(
                          (m) => m.GeneralPage,
                        ),
                    },
                  },
                  {
                    path: "ai",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/ai/ai-page").then(
                          (m) => m.AiPage,
                        ),
                    },
                  },
                  {
                    path: "integrations",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/integrations-page").then(
                          (m) => m.IntegrationsPage,
                        ),
                    },
                  },
                  {
                    path: "credentials",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/credentials/credentials-page").then(
                          (m) => m.CredentialsPage,
                        ),
                    },
                  },
                  {
                    path: "notifications",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/notifications-page").then(
                          (m) => m.NotificationsPage,
                        ),
                    },
                  },
                  {
                    path: "keyboard-shortcuts",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/keyboard-shortcuts/keyboard-shortcuts-redirect-page").then(
                          (m) => m.KeyboardShortcutsRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "sounds",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/sounds-page").then(
                          (m) => m.SoundsPage,
                        ),
                    },
                  },
                  {
                    path: "voice",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/voice-page").then(
                          (m) => m.VoicePage,
                        ),
                    },
                  },
                  {
                    path: "devices",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/devices-redirect-page").then(
                          (m) => m.DevicesRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "security",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/security-redirect-page").then(
                          (m) => m.SecurityRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "archive",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/archive-redirect-page").then(
                          (m) => m.ArchiveRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "usage",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/usage-page").then(
                          (m) => m.UsagePage,
                        ),
                    },
                  },
                  {
                    path: "activity",
                    lazy: {
                      Component: () =>
                        import("@/activity-page-route").then(
                          (m) => m.ActivityPage,
                        ),
                    },
                  },
                  {
                    path: "community",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/community-page").then(
                          (m) => m.CommunityPage,
                        ),
                    },
                  },
                  { path: "mcp", Component: McpSettingsRedirect },
                  {
                    path: "debug",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/debug-page").then(
                          (m) => m.DebugPage,
                        ),
                    },
                  },
                  { path: "advanced", Component: AdvancedSettingsRedirect },
                  {
                    path: "danger-zone",
                    lazy: {
                      Component: () =>
                        import("@/domains/settings/pages/danger-zone-redirect-page").then(
                          (m) => m.DangerZoneRedirectPage,
                        ),
                    },
                  },
                ],
              },

              {
                path: "logs",
                lazy: {
                  Component: () =>
                    import("@/domains/logs/logs-layout").then(
                      (m) => m.LogsLayout,
                    ),
                },
                children: [
                  {
                    index: true,
                    lazy: {
                      Component: () =>
                        import("@/domains/logs/pages/usage-redirect-page").then(
                          (m) => m.UsageRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "usage",
                    lazy: {
                      Component: () =>
                        import("@/domains/logs/pages/usage-redirect-page").then(
                          (m) => m.UsageRedirectPage,
                        ),
                    },
                  },
                  {
                    path: "emails",
                    lazy: {
                      Component: () =>
                        import("@/domains/logs/pages/emails-page").then(
                          (m) => m.EmailsPage,
                        ),
                    },
                  },
                ],
              },
            ],
          },

          {
            Component: ChatLayoutRoute,
            children: [
              {
                ErrorBoundary: RouteErrorBoundary,
                children: [
                  // ChatPage / DocumentViewerPage render for the resolved
                  // assistant the serving shell loaded web with.
                  { index: true, Component: ChatPage },
                  {
                    path: "conversations",
                    Component: NewConversationRoute,
                  },
                  {
                    path: "conversations/:conversationId",
                    Component: ChatPage,
                  },
                  {
                    path: "conversations/:conversationId/inspect",
                    lazy: {
                      Component: () =>
                        import("@/domains/chat/inspector/inspect-page").then(
                          (m) => m.InspectPage,
                        ),
                    },
                  },
                  // The app the viewer shows is part of the URL so browser Back
                  // closes it (see `useAppRouteSync`). Same component and the
                  // same lifecycle tolerance as the conversation route above;
                  // the extra segment only adds the `appId` param.
                  {
                    path: `conversations/:conversationId/${CONVERSATION_APP_SEGMENT}/:appId`,
                    Component: ChatPage,
                  },
                  {
                    path: "documents/:surfaceId",
                    lazy: {
                      Component: () =>
                        import("@/domains/chat/document-viewer-page").then(
                          (m) => m.DocumentViewerPage,
                        ),
                    },
                  },
                  // `/assistant/home` is a URL bookmarks and login `returnTo`
                  // links still name, so it forwards to the assistant root
                  // instead of reaching the catch-all. Ungated: a redirect
                  // needs no assistant.
                  {
                    path: "home",
                    lazy: {
                      Component: () =>
                        import("@/domains/notifications/activity-redirect-page").then(
                          (m) => m.ActivityRedirectPage,
                        ),
                    },
                  },
                  {
                    children: [
                      {
                        lazy: {
                          Component: () =>
                            import("@/domains/intelligence/intelligence-layout").then(
                              (m) => m.IntelligenceLayout,
                            ),
                        },
                        children: [
                          {
                            path: "identity",
                            lazy: {
                              Component: () =>
                                import("@/identity-page-route").then(
                                  (m) => m.IdentityPageRoute,
                                ),
                            },
                          },
                          {
                            path: "personality",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/personality-page").then(
                                  (m) => m.PersonalityPage,
                                ),
                            },
                          },
                          // Schedules list + per-schedule deep links. One component:
                          // SchedulesPage reads `:scheduleId` to focus a schedule's
                          // detail drawer.
                          {
                            path: "schedules",
                            lazy: {
                              Component: () =>
                                import("@/domains/schedules/schedules-page").then(
                                  (m) => m.SchedulesPage,
                                ),
                            },
                          },
                          {
                            path: "schedules/:scheduleId",
                            lazy: {
                              Component: () =>
                                import("@/domains/schedules/schedules-page").then(
                                  (m) => m.SchedulesPage,
                                ),
                            },
                          },
                          {
                            path: "memory",
                            lazy: {
                              Component: () =>
                                import("@/memory-page-route").then(
                                  (m) => m.MemoryPageRoute,
                                ),
                            },
                          },
                          // Skills + plugins merged into one list. The legacy list
                          // URLs redirect here; the per-item detail routes stay.
                          {
                            path: "superpowers",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/superpowers-page").then(
                                  (m) => m.SuperpowersPage,
                                ),
                            },
                          },
                          {
                            path: "plugins",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/plugins-page").then(
                                  (m) => m.PluginsPage,
                                ),
                            },
                          },
                          {
                            path: "plugins/:name",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/plugin-detail-page").then(
                                  (m) => m.PluginDetailPage,
                                ),
                            },
                          },
                          {
                            path: "skills",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/skills-page").then(
                                  (m) => m.SkillsPage,
                                ),
                            },
                          },
                          {
                            path: "skills/:skillId",
                            lazy: {
                              Component: () =>
                                import("@/domains/intelligence/skill-detail-page").then(
                                  (m) => m.SkillDetailPage,
                                ),
                            },
                          },
                          {
                            path: "workspace",
                            lazy: {
                              Component: () =>
                                import("@/domains/workspace/workspace-page").then(
                                  (m) => m.WorkspacePage,
                                ),
                            },
                          },
                          {
                            path: "contacts",
                            lazy: {
                              Component: () =>
                                import("@/contacts-page-route").then(
                                  (m) => m.ContactsPageRoute,
                                ),
                            },
                          },
                          {
                            // Same page, with the selected contact in the URL
                            // so a row is linkable, survives a reload, and is
                            // a screen Back can leave. `/contacts` alone still
                            // resolves, landing on the guardian.
                            path: "contacts/:contactId",
                            lazy: {
                              Component: () =>
                                import("@/contacts-page-route").then(
                                  (m) => m.ContactsPageRoute,
                                ),
                            },
                          },
                          {
                            path: "channels",
                            lazy: {
                              Component: () =>
                                import("@/channels-page-route").then(
                                  (m) => m.ChannelsPageRoute,
                                ),
                            },
                          },
                          {
                            path: "inbox",
                            lazy: {
                              Component: () =>
                                import("@/assistant-inbox-page-route").then(
                                  (m) => m.AssistantInboxPageRoute,
                                ),
                            },
                          },
                          {
                            // Same page, with the selected channel in the URL
                            // so a row is linkable and survives a reload.
                            // `/channels` alone still resolves, landing on the
                            // first row.
                            path: "channels/:channelId",
                            lazy: {
                              Component: () =>
                                import("@/channels-page-route").then(
                                  (m) => m.ChannelsPageRoute,
                                ),
                            },
                          },
                          {
                            path: "library",
                            lazy: {
                              Component: () =>
                                import("@/domains/library/library-page").then(
                                  (m) => m.LibraryPage,
                                ),
                            },
                          },
                        ],
                      },
                      // The app viewer stays outside IntelligenceLayout: it renders
                      // full-bleed and must not inherit the section chrome.
                      {
                        path: "library/:appId",
                        lazy: {
                          Component: () =>
                            import("@/domains/library/library-detail-page").then(
                              (m) => m.LibraryDetailPage,
                            ),
                        },
                      },
                    ],
                  },
                ], // end inner chunk-fail boundary (chat-side)
              },
            ],
          },

          // Catch-all within /assistant/*
          { path: "*", Component: NotFound },
        ], // end outer chunk-fail boundary (/assistant)
      },
    ],
  },

  // Top-level catch-all
  { path: "*", ErrorBoundary: RouteErrorBoundary, Component: NotFound },
];

export const router = createBrowserRouter(routeTree as never, {
  basename: BUNDLE_BASE_NAME,
  future: { v8_middleware: true },
});
