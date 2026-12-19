import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, SearchX } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import {
  Navigate,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { SkillRemovalDialog } from "@/components/skill-removal-dialog";
import {
  parseSkillDetailTab,
  SkillDetail,
  type SkillDetailTab,
} from "@/domains/intelligence/components/skills/skill-detail";
import { SkillDetailMobile } from "@/domains/intelligence/components/skills/skill-detail-mobile";
import { SkillsErrorState } from "@/domains/intelligence/components/skills/skills-error-state";
import { SkillsLoadingState } from "@/domains/intelligence/components/skills/skills-loading-state";
import { SkillsStateCard } from "@/domains/intelligence/components/skills/skills-state-card";
import { type SkillInfo } from "@/domains/intelligence/skills/types";
import { useSkillActions } from "@/domains/intelligence/skills/use-skill-actions";
import {
  skillsByIdGetOptions,
  skillsGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { useEdgeSwipeBack } from "@/hooks/use-edge-swipe-back";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useTranslation } from "@/i18n";
import { routes } from "@/utils/routes";
import { Button } from "@mycadet/design-library";

/**
 * Dedicated page for a single skill at `/assistant/skills/:skillId`.
 *
 * Resolves the skill from the same catalog list query the Skills tab uses
 * (cache-shared, so navigating from the list renders instantly) and renders
 * the existing `SkillDetail` / `SkillDetailMobile` views. Removing the skill
 * navigates back to the list.
 */
export function SkillDetailPage() {
  const { t } = useTranslation("intelligence");
  const assistantId = useActiveAssistantId();
  const { skillId } = useParams<{ skillId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { pathname } = location;
  const isMobile = useIsMobile();
  const swipeContainerRef = useRef<HTMLDivElement>(null);

  // Two origins ride in as router state. The My Superpowers list passes its
  // current query string (search/filter/category) as `listSearch` so the back
  // button restores the same filtered view. Chat surfaces (the skill-created
  // card, the panel's "Go to skill" button, and the narrow-viewport panel
  // hand-off) pass their conversation location as `backTo` so every back
  // affordance returns to the conversation the skill was opened from. Direct
  // deep-links carry no state and fall back to the plain list.
  const routerState = location.state as {
    listSearch?: unknown;
    backTo?: unknown;
  } | null;
  const listSearch =
    typeof routerState?.listSearch === "string" ? routerState.listSearch : "";
  // In-app pathname+search only. State never round-trips through the URL,
  // but the guard keeps a malformed value from reading as an external or
  // scheme-relative destination.
  const backTo =
    typeof routerState?.backTo === "string" &&
    routerState.backTo.startsWith("/") &&
    !routerState.backTo.startsWith("//")
      ? routerState.backTo
      : null;

  // The desktop view's Files/History tab rides `?tab=`, so an in-chat card
  // can link straight to a skill's history
  // (`/assistant/skills/:skillId?tab=history`). Files is the default and
  // keeps the URL clean; a tab change replaces rather than pushes so Back
  // still leaves the page, and carries the entry's router state forward so
  // the list search above survives the switch.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = parseSkillDetailTab(searchParams.get("tab"));
  const handleTabChange = useCallback(
    (next: SkillDetailTab) => {
      const params = new URLSearchParams(searchParams);
      if (next === "history") {
        params.set("tab", "history");
      } else {
        params.delete("tab");
      }
      setSearchParams(params, { replace: true, state: location.state });
    },
    [searchParams, setSearchParams, location.state],
  );

  const skillsQuery = useQuery({
    ...skillsGetOptions({
      path: { assistant_id: assistantId },
      query: { include: "catalog" },
    }),
    select: (data): SkillInfo[] => data.skills,
    refetchOnMount: "always",
  });

  // Where leaving the page lands: the conversation the skill was opened
  // from when the entry carried one, otherwise the (possibly filtered) list.
  const exitTarget = backTo ?? `${routes.superpowers}${listSearch}`;

  const handleBack = useCallback(() => {
    // Push, don't replace: the origin is a live page, so history stays
    // walkable and browser Back can still reach this detail entry.
    navigate(exitTarget);
  }, [navigate, exitTarget]);

  const handleRemovedExit = useCallback(() => {
    // Replace (rather than push) so browser Back doesn't bounce the user
    // back to this detail entry, a not-found page once the skill is
    // removed.
    navigate(exitTarget, { replace: true });
  }, [navigate, exitTarget]);

  useEdgeSwipeBack({
    containerRef: swipeContainerRef,
    onBack: handleBack,
    enabled: isMobile,
    navKey: pathname,
    // Path only: the exit target's search params are carried by `handleBack`
    // and play no part in matching the route branch to warm.
    prefetchHref: exitTarget.split("?")[0] ?? exitTarget,
  });

  const {
    handleInstall,
    handleRemove,
    isInstallingSkill,
    isRemovingSkill,
    skillPendingRemoval,
    confirmRemove,
    cancelRemove,
  } = useSkillActions(assistantId, { onRemoved: handleRemovedExit });

  const skills = skillsQuery.data;
  const skill = useMemo(
    () => skills?.find((s) => s.id === skillId) ?? null,
    [skills, skillId],
  );

  const lineageQuery = useQuery({
    ...skillsByIdGetOptions({
      path: { assistant_id: assistantId, id: skillId ?? "" },
    }),
    enabled: Boolean(skillId) && skill?.origin === "assistant-memory",
    select: (data) =>
      data.skill.origin === "assistant-memory"
        ? (data.skill.sourceConversationId ?? null)
        : null,
  });

  if (!skillId) {
    return <Navigate to={routes.superpowers} replace />;
  }

  if (skillsQuery.isLoading) {
    return <SkillsLoadingState />;
  }

  if (skillsQuery.isError && !skill) {
    return <SkillsErrorState />;
  }

  if (!skill && skillsQuery.isFetching) {
    return <SkillsLoadingState />;
  }

  if (!skill) {
    return (
      <SkillsStateCard
        icon={SearchX}
        title={t("skillDetailPage.notFoundTitle")}
        subtitle={t("skillDetailPage.notFoundSubtitle")}
      >
        <Button
          type="button"
          variant="outlined"
          className="mt-4"
          leftIcon={<ArrowLeft aria-hidden />}
          onClick={handleBack}
        >
          {t(
            backTo
              ? "skillDetailPage.backToConversation"
              : "skillDetailPage.backToSuperpowers",
          )}
        </Button>
      </SkillsStateCard>
    );
  }

  const detailProps = {
    assistantId,
    skill,
    onBack: handleBack,
    backToConversation: backTo !== null,
    onInstall: () => handleInstall(skill),
    onRemove: () => handleRemove(skill),
    isInstalling: isInstallingSkill(skill),
    isRemoving: isRemovingSkill(skill),
    sourceConversationId: lineageQuery.data ?? undefined,
  };

  return (
    <>
      {isMobile ? (
        <SkillDetailMobile
          {...detailProps}
          swipeContainerRef={swipeContainerRef}
        />
      ) : (
        <SkillDetail {...detailProps} tab={tab} onTabChange={handleTabChange} />
      )}
      <SkillRemovalDialog
        skillName={skillPendingRemoval?.name ?? null}
        onConfirm={confirmRemove}
        onCancel={cancelRemove}
      />
    </>
  );
}
