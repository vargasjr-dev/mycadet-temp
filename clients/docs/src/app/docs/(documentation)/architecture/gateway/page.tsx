import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "../architecture-breadcrumb";

export const metadata = createMetadata({
  title: "How the Gateway Works | Cadet Docs",
  description: "How the Gateway routes requests and protects its data.",
  path: "/docs/architecture/gateway",
});

export default function GatewayArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture/gateway"
      title="How the Gateway Works"
      breadcrumb={<ArchitectureBreadcrumb current="Gateway" />}
    />
  );
}
