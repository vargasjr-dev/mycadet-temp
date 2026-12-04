import { RoadmapContent } from "@/app/docs/_components/roadmap-content";
import { createMetadata } from "@/lib/metadata";

export const metadata = createMetadata({
  title: "Roadmap | Cadet",
  description:
    "What's coming to Cadet — shipping soon, up next, on the horizon, and what we're exploring.",
  path: "/roadmap",
});

export default function RoadmapPage() {
  // The marketing shell has no docs-shell ancestor, so the docs reading
  // width (.docs-shell .docs-main) doesn't apply — mirror the docs layout's
  // centered content row here: same 1280px band, padding, and content+TOC
  // flex, with the reading column capped in marketing.css.
  return (
    <div className="mx-auto flex w-full max-w-[1280px] items-start gap-6 px-4 py-6 md:px-10 md:pb-10 md:pt-5">
      <RoadmapContent />
    </div>
  );
}
