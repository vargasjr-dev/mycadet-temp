import { Navigate, useSearchParams } from "react-router";

import { routes } from "@/utils/routes";

export function SkillsPage() {
  const [searchParams] = useSearchParams();

  const skillId = searchParams.get("skill");
  if (skillId) {
    return <Navigate to={routes.skills.detail(skillId)} replace />;
  }

  const search = searchParams.toString();
  return (
    <Navigate
      to={`${routes.superpowers}${search ? `?${search}` : ""}`}
      replace
    />
  );
}
