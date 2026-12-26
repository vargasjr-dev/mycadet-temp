import Link from "next/link";

type ArchitecturePage =
  | "Architecture"
  | "Cadet"
  | "Gateway"
  | "Assistant"
  | "Runtime"
  | "Credential Vault";

export function ArchitectureBreadcrumb({
  current,
}: {
  current: ArchitecturePage;
}) {
  return (
    <nav aria-label="Breadcrumb" className="text-balance [&_a:hover]:underline">
      <Link href="/docs">Docs</Link>
      <span aria-hidden="true"> / </span>
      {current !== "Architecture" && (
        <>
          <Link href="/docs/architecture">Architecture</Link>
          <span aria-hidden="true"> / </span>
        </>
      )}
      {current !== "Architecture" && current !== "Cadet" && (
        <>
          <Link href="/docs/architecture/cadet">Cadet</Link>
          <span aria-hidden="true"> / </span>
        </>
      )}
      {current === "Runtime" && (
        <>
          <Link href="/docs/architecture/assistant">Assistant</Link>
          <span aria-hidden="true"> / </span>
        </>
      )}
      <span aria-current="page" className="whitespace-nowrap">
        {current}
      </span>
    </nav>
  );
}
