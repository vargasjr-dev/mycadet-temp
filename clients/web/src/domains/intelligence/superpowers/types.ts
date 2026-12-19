import type { SkillOrigin } from "@/domains/intelligence/skills/types";

export type SuperpowerFilter =
  | "all"
  | "installed"
  | "available"
  | "skills"
  | "plugins"
  | SkillOrigin;
