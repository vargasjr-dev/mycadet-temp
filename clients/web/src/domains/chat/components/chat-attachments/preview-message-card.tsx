import { Download } from "lucide-react";
import { useTranslation } from "@/i18n";

import { Button } from "@mycadet/design-library";

interface PreviewMessageCardProps {
  message: string;
  filename: string;
  onDownload: () => void;
  /** Disable the download affordance when there is no fetchable URL yet. */
  downloadDisabled?: boolean;
}

export function PreviewMessageCard({
  message,
  filename,
  onDownload,
  downloadDisabled = false,
}: PreviewMessageCardProps) {
  const { t } = useTranslation("chat");
  return (
    <div className="w-full max-w-sm rounded-lg border border-white/15 bg-white/[0.08] p-8 text-center">
      <p className="text-body-medium-lighter text-white/80">{message}</p>
      <Button
        variant="ghost"
        leftIcon={<Download />}
        onClick={onDownload}
        disabled={downloadDisabled}
        aria-label={t("previewMessageCard.downloadAria", { filename })}
        className="mt-4 text-white/70 hover:bg-white/10 hover:text-white max-md:bg-transparent"
        tintColor="currentColor"
      >
        {t("previewMessageCard.download")}
      </Button>
    </div>
  );
}
