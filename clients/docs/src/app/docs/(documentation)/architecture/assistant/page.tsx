import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "../architecture-breadcrumb";

export const metadata = createMetadata({
  title: "How the Assistant Works | Cadet Docs",
  description:
    "How the Assistant runs conversations, tools and background work.",
  path: "/docs/architecture/assistant",
});

export default function AssistantArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture/assistant"
      title="How the Assistant Works"
      breadcrumb={<ArchitectureBreadcrumb current="Assistant" />}
    />
  );
}
