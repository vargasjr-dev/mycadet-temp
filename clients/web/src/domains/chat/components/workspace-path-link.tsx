import { MARKDOWN_INLINE_CODE_CLASS } from "@mycadet/design-library";
import { useTranslation } from "@/i18n";
import {
  toCadetWorkspaceHref,
  workspaceBasenameOf,
} from "@/utils/workspace-path-links";

export interface WorkspacePathLinkProps {
  /** Workspace-relative path, set by `rehypeWorkspacePath`. */
  path?: string;
  raw?: string;
  /**
   * Where a click on the path goes, given its `cadet://` href and its
   * basename. The caller points this at the same destination an explicitly
   * linked file reaches, so the two affordances behave alike. Without it
   * there is no affordance to offer and the span stays plain code.
   */
  onOpen?: (href: string, linkText: string) => void;
}

export function WorkspacePathLink({
  path,
  raw,
  onOpen,
}: WorkspacePathLinkProps) {
  const { t } = useTranslation("chat");
  const label = raw ?? path ?? "";

  if (!path || !onOpen) {
    return <code className={MARKDOWN_INLINE_CODE_CLASS}>{label}</code>;
  }

  return (
    <button
      type="button"
      onClick={() =>
        onOpen(toCadetWorkspaceHref(path), workspaceBasenameOf(path))
      }
      className={`${MARKDOWN_INLINE_CODE_CLASS} cursor-pointer text-[var(--system-positive-strong)] underline decoration-dotted underline-offset-2 hover:opacity-80`}
      title={t("workspacePathLink.openTitle", { path })}
    >
      {label}
    </button>
  );
}
