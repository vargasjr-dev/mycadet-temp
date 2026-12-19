import type { SkillsGetResponses } from "@/generated/daemon/types.gen";

export type SkillOrigin =
  | "cadet"
  | "clawhub"
  | "skillssh"
  | "custom"
  | "assistant-memory";

export type SkillKind = "bundled" | "installed" | "catalog";

export type SkillStatus = "enabled" | "disabled" | "available";

export type SkillCategory = string;

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  icon?: string;
  emoji?: string;
  kind: SkillKind;
  status: SkillStatus;
  origin: SkillOrigin;
  category: SkillCategory;
  slug?: string;
  author?: string;
  stars?: number;
  installs?: number;
  reports?: number;
  publishedAt?: string;
  version?: string;
  sourceRepo?: string;
}

type GeneratedSkill = SkillsGetResponses[200]["skills"][number];

type AssertAssignable<_Target, _Source extends _Target> = true;
type _SkillInfoCompat = AssertAssignable<SkillInfo, GeneratedSkill>;

export function isInstalledSkill(skill: SkillInfo): boolean {
  return skill.kind === "installed" || skill.kind === "bundled";
}

export function isAvailableSkill(skill: SkillInfo): boolean {
  return skill.kind === "catalog";
}
