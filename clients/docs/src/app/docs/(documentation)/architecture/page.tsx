import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "./architecture-breadcrumb";

export const metadata = createMetadata({
  title: "Today's Architecture | Cadet Docs",
  description: "How your Cadet and the broader ecosystem works today.",
  path: "/docs/architecture",
});

export default function ArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture"
      title="Today's Architecture"
      breadcrumb={<ArchitectureBreadcrumb current="Architecture" />}
    />
  );
}
