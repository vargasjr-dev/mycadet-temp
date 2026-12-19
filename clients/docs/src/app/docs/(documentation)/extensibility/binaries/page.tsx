import { ExtensibilityBinariesContent } from "@/app/docs/_components/extensibility-binaries-content";
import { createMetadata } from "@/lib/metadata";

export const metadata = createMetadata({
  title: "Binaries | Cadet Docs",
  description:
    "Ship a command in a plugin’s bin directory and test it with Cadet’s Bash tool.",
  path: "/docs/extensibility/binaries",
});

export default function ExtensibilityBinariesPage() {
  return <ExtensibilityBinariesContent />;
}
