import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "../../architecture-breadcrumb";

const path = "/docs/architecture/assistant/runtime";

export const metadata = createMetadata({
  title: "How the Assistant Runtime Server Works | Cadet Docs",
  description:
    "How the Assistant handles HTTP requests and WebSocket streams from the Gateway.",
  path,
});

export default function RuntimeArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture/assistant/runtime"
      title="How the Assistant Runtime Server Works"
      breadcrumb={<ArchitectureBreadcrumb path={path} />}
    />
  );
}
