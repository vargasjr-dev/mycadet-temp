import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { DetailDrawer, MobileDetailOverlay } from "@/components/detail-drawer";
import { CreateScheduleModal } from "@/domains/settings/components/create-schedule-modal";
import {
  ScheduleProfileRebaseDialog,
  useScheduleProfileRebase,
} from "@/domains/settings/components/schedule-profile-rebase";
import { SystemTasksSection } from "@/domains/settings/components/system-tasks-section";
import { useSystemTasks } from "@/domains/settings/hooks/use-system-tasks";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { navigateToNewConversation } from "@/utils/conversation-navigation";
import { routes } from "@/utils/routes";
import { useEffectiveTimezone } from "@/utils/use-effective-timezone";

import type { SystemTaskKind } from "@/domains/settings/types/schedules";

import { ScheduleDetailPanel } from "./components/schedule-detail-panel";
import { SchedulesPanel } from "./components/schedules-panel";
import { SystemTaskDetailPanel } from "./components/system-task-detail-panel";
import { WatcherDetailPanel } from "./components/watcher-detail-panel";
import { WatchersSection } from "./components/watchers-section";
import { useSchedulesData } from "./hooks/use-schedules-data";
import { useWatchers } from "./hooks/use-watchers";

/**
 * Schedules — a drill-down section under the assistant overview. Mounted
 * inside `IntelligenceLayout`, which provides the shared page shell, heading,
 * and back chevron (the same chrome as Skills, Plugins, Workspace).
 *
 * The focused schedule is URL-owned (`/assistant/schedules/:scheduleId`) so
 * deep links, bookmarks, and back/forward work; system-task and
 * watcher selection is local state since they have no per-item URLs.
 */
export function SchedulesPage() {
  const navigate = useNavigate();
  const { scheduleId } = useParams();
  const assistantId = useActiveAssistantId();
  const isMobile = useIsMobile();
  const tz = useEffectiveTimezone();

  const schedules = useSchedulesData(assistantId);
  const systemTasks = useSystemTasks(assistantId, tz);
  const { watchers, update: updateWatcher } = useWatchers(assistantId);

  const [createScheduleOpen, setCreateScheduleOpen] = useState(false);
  const selectedScheduleId = scheduleId ?? null;
  const [selectedSystemTaskKind, setSelectedSystemTaskKind] =
    useState<SystemTaskKind | null>(null);
  const [selectedWatcherId, setSelectedWatcherId] = useState<string | null>(
    null,
  );
  const selectedWatcher = watchers.find((w) => w.id === selectedWatcherId);
  // The "Past" accordion open-state is lifted here so it survives the section
  // remount that happens when the detail drawer opens (the section reparents
  // into ResizablePanel). Otherwise opening a row collapses the accordion.
  const [pastSchedulesOpen, setPastSchedulesOpen] = useState(false);

  const handleSelectScheduleId = useCallback(
    (id: string | null) => {
      navigate(id ? routes.schedules.detail(id) : routes.schedules.root);
    },
    [navigate],
  );

  const selectedSchedule = selectedScheduleId
    ? (schedules.recurring.find((s) => s.id === selectedScheduleId) ??
      schedules.oneTime.find((s) => s.id === selectedScheduleId) ??
      schedules.pastOneTime.find((s) => s.id === selectedScheduleId) ??
      null)
    : null;

  // Drop the selection if the schedule disappears (e.g. after a delete/refetch,
  // or a deep link to a now-deleted id). Gate on `!isLoading` so a deep link to
  // `/schedules/:id` doesn't clear the URL before the list has loaded, and on
  // `!isError` so a failed fetch doesn't destroy the deep link — after a retry
  // succeeds, the still-present URL re-opens the schedule's drawer.
  useEffect(() => {
    if (
      selectedScheduleId &&
      !schedules.isLoading &&
      !schedules.isError &&
      !selectedSchedule
    ) {
      handleSelectScheduleId(null);
    }
  }, [
    selectedScheduleId,
    selectedSchedule,
    schedules.isLoading,
    schedules.isError,
    handleSelectScheduleId,
  ]);

  const systemTaskAvailable =
    selectedSystemTaskKind === "heartbeat"
      ? systemTasks.heartbeatConfig != null
      : selectedSystemTaskKind === "consolidation"
        ? systemTasks.consolidationConfig?.available === true
        : selectedSystemTaskKind === "retrospective"
          ? systemTasks.retrospectiveConfig?.available === true
          : false;

  // Drop the selection if the task becomes unavailable (e.g. memory turned
  // off), but only once its config has loaded so we don't clear mid-fetch.
  useEffect(() => {
    if (
      selectedSystemTaskKind &&
      !systemTasks.isLoading &&
      !systemTaskAvailable
    ) {
      setSelectedSystemTaskKind(null);
    }
  }, [selectedSystemTaskKind, systemTaskAvailable, systemTasks.isLoading]);

  // The right pane shows one detail at a time — selecting a user schedule
  // closes any system-task or watcher detail, and vice versa.
  const handleSelectSchedule = useCallback(
    (id: string) => {
      setSelectedSystemTaskKind(null);
      setSelectedWatcherId(null);
      handleSelectScheduleId(id);
    },
    [handleSelectScheduleId],
  );

  const handleSelectSystemTask = useCallback(
    (kind: SystemTaskKind) => {
      // Clear the focused schedule from the URL only when one is set, so
      // selecting a system task doesn't push a redundant history entry.
      if (selectedScheduleId) {
        handleSelectScheduleId(null);
      }
      setSelectedWatcherId(null);
      setSelectedSystemTaskKind(kind);
    },
    [handleSelectScheduleId, selectedScheduleId],
  );

  const handleSelectWatcher = useCallback(
    (id: string) => {
      if (selectedScheduleId) {
        handleSelectScheduleId(null);
      }
      setSelectedSystemTaskKind(null);
      setSelectedWatcherId(id);
    },
    [handleSelectScheduleId, selectedScheduleId],
  );

  const handleStartNewChat = useCallback(() => {
    navigateToNewConversation(navigate);
  }, [navigate]);

  const listedSchedules = useMemo(
    () => [
      ...schedules.recurring,
      ...schedules.oneTime,
      ...schedules.pastOneTime,
    ],
    [schedules.recurring, schedules.oneTime, schedules.pastOneTime],
  );
  const profileRebase = useScheduleProfileRebase(
    assistantId,
    listedSchedules,
    schedules.refetch,
  );

  const scheduleDetail = selectedSchedule ? (
    <ScheduleDetailPanel
      schedule={selectedSchedule}
      assistantId={assistantId}
      usage={schedules.usageForSchedule(selectedSchedule.id)}
      isPast={schedules.pastOneTime.some(
        (schedule) => schedule.id === selectedSchedule.id,
      )}
      onClose={() => handleSelectScheduleId(null)}
      onDeleted={() => {
        handleSelectScheduleId(null);
        schedules.refetch();
      }}
    />
  ) : null;

  const systemTaskDetail =
    selectedSystemTaskKind && systemTaskAvailable ? (
      <SystemTaskDetailPanel
        kind={selectedSystemTaskKind}
        assistantId={assistantId}
        systemTasks={systemTasks}
        onClose={() => setSelectedSystemTaskKind(null)}
      />
    ) : null;

  const watcherDetail = selectedWatcher ? (
    <WatcherDetailPanel
      key={selectedWatcher.id}
      assistantId={assistantId}
      watcher={selectedWatcher}
      update={updateWatcher}
      onClose={() => setSelectedWatcherId(null)}
    />
  ) : null;

  const detail = scheduleDetail ?? systemTaskDetail ?? watcherDetail;

  const section = (
    <SchedulesPanel
      recurring={schedules.recurring}
      oneTime={schedules.oneTime}
      pastOneTime={schedules.pastOneTime}
      usageForSchedule={schedules.usageForSchedule}
      isLoading={schedules.isLoading}
      isError={schedules.isError}
      refetch={schedules.refetch}
      onToggle={schedules.handleToggle}
      onSelectSchedule={handleSelectSchedule}
      selectedScheduleId={selectedScheduleId}
      onStartNewChat={handleStartNewChat}
      onCreateSchedule={() => setCreateScheduleOpen(true)}
      pastOpen={pastSchedulesOpen}
      onPastOpenChange={setPastSchedulesOpen}
      onRebaseProfiles={
        profileRebase.canRebase ? profileRebase.requestRebase : undefined
      }
      defaultProfileLabel={profileRebase.defaultProfileLabel ?? undefined}
      watchersSlot={
        watchers.length > 0 ? (
          <WatchersSection
            watchers={watchers}
            selectedWatcherId={selectedWatcherId}
            onSelect={handleSelectWatcher}
            onToggle={(id, enabled) =>
              updateWatcher.mutate({ id, changes: { enabled } })
            }
          />
        ) : null
      }
      systemTasksSlot={
        <SystemTasksSection
          heartbeatConfig={systemTasks.heartbeatConfig}
          consolidationConfig={systemTasks.consolidationConfig}
          retrospectiveConfig={systemTasks.retrospectiveConfig}
          heartbeatUsage={systemTasks.heartbeatUsage}
          consolidationUsage={systemTasks.consolidationUsage}
          retrospectiveUsage={systemTasks.retrospectiveUsage}
          isLoading={systemTasks.isLoading}
          hasError={systemTasks.hasError}
          onRetry={systemTasks.refetchAll}
          onSelectHeartbeat={() => handleSelectSystemTask("heartbeat")}
          onSelectConsolidation={() => handleSelectSystemTask("consolidation")}
          onSelectRetrospective={() => handleSelectSystemTask("retrospective")}
        />
      }
    />
  );

  const rebaseDialog = (
    <ScheduleProfileRebaseDialog {...profileRebase.dialogProps} />
  );

  // On mobile the detail takes over the whole screen; on desktop it opens as
  // a drawer beside the list, under the layout's fixed heading.
  if (detail && isMobile) {
    return (
      <>
        <MobileDetailOverlay>{detail}</MobileDetailOverlay>
        {rebaseDialog}
      </>
    );
  }

  return (
    <>
      {detail && !isMobile ? (
        <DetailDrawer
          storageKey="schedulesDetailDrawerWidth"
          detailKey={
            selectedScheduleId ??
            selectedSystemTaskKind ??
            selectedWatcherId ??
            undefined
          }
          section={section}
          detail={detail}
        />
      ) : (
        section
      )}
      <CreateScheduleModal
        isOpen={createScheduleOpen}
        assistantId={assistantId}
        onClose={() => setCreateScheduleOpen(false)}
        onCreated={() => {
          setCreateScheduleOpen(false);
          schedules.refetch();
        }}
      />
      {rebaseDialog}
    </>
  );
}
