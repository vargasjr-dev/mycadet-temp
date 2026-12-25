import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "../architecture-breadcrumb";

export const metadata = createMetadata({
  title: "How the Cadet Works | Cadet Docs",
  description: "How the Gateway, Assistant and Credential Vault work together.",
  path: "/docs/architecture/cadet",
});

export default function CadetArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture/cadet"
      title="How the Cadet Works"
      breadcrumb={<ArchitectureBreadcrumb current="Cadet" />}
    />
  );
}
