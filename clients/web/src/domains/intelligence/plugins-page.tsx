import { Navigate, useSearchParams } from "react-router";

import { routes } from "@/utils/routes";

export function PluginsPage() {
  const [searchParams] = useSearchParams();
  const search = searchParams.toString();
  return (
    <Navigate
      to={`${routes.superpowers}${search ? `?${search}` : ""}`}
      replace
    />
  );
}
