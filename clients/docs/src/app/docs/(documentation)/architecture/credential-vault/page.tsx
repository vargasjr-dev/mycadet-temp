import { MarkdownDoc } from "@/app/docs/_components/markdown-doc";
import { createMetadata } from "@/lib/metadata";

import { ArchitectureBreadcrumb } from "../architecture-breadcrumb";

export const metadata = createMetadata({
  title: "How the Credential Vault Works | Cadet Docs",
  description:
    "How the Credential Vault uses secrets on behalf of the Assistant.",
  path: "/docs/architecture/credential-vault",
});

export default function CredentialVaultArchitecturePage() {
  return (
    <MarkdownDoc
      file="architecture/credential-vault"
      title="How the Credential Vault Works"
      breadcrumb={<ArchitectureBreadcrumb current="Credential Vault" />}
    />
  );
}
