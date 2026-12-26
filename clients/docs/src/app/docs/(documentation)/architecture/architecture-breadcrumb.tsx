import type { Route } from "next";
import Link from "next/link";
import { Fragment } from "react";

export function ArchitectureBreadcrumb({ path }: { path: Route }) {
  const segments = path.split("/").filter(Boolean);
  const crumbs = segments.map((segment, index) => ({
    href: "/" + segments.slice(0, index + 1).join("/"),
    label: segment
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" "),
  }));

  // Cadet components have short URLs directly under /docs/architecture.
  if (segments[2] && segments[2] !== "cadet") {
    crumbs.splice(2, 0, { href: "/docs/architecture/cadet", label: "Cadet" });
  }

  return (
    <nav aria-label="Breadcrumb" className="text-balance [&_a:hover]:underline">
      {crumbs.map(({ href, label }) => (
        <Fragment key={href}>
          {href === path ? (
            <span aria-current="page" className="whitespace-nowrap">
              {label}
            </span>
          ) : (
            <>
              <Link href={{ pathname: href }}>{label}</Link>
              <span aria-hidden="true"> / </span>
            </>
          )}
        </Fragment>
      ))}
    </nav>
  );
}
