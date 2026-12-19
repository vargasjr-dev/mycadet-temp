export interface ExternalSourceLink {
  appUrl?: string;
  webUrl?: string;
}

export function getExternalLinkUrl(
  link: ExternalSourceLink | null | undefined,
): string | undefined {
  return link?.webUrl ?? link?.appUrl;
}
