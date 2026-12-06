import Link from "next/link";

import CharacterPool from "@/components/character-avalanche";
import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav";

import "./(marketing)/marketing.css";

/**
 * The global 404. Next renders this with only the root layout, so the
 * marketing chrome (nav, footer, palette) mounts here directly — the
 * (marketing) group's layout never wraps this file. The cast pooling along
 * the fold is the community page's greeting pattern: a miss that still
 * feels like the site, with the two exits that matter.
 */
export default function NotFound() {
  return (
    <div
      className="marketing"
      style={{ minHeight: "100dvh", display: "flex", flexDirection: "column" }}
    >
      <SiteNav />
      <main
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          textAlign: "center",
          padding: "48px 24px 0",
          position: "relative",
          overflow: "hidden",
        }}
      >
        <div style={{ position: "relative", zIndex: 2 }}>
          <h1
            style={{
              fontSize: "clamp(72px, 14vw, 160px)",
              lineHeight: 1,
              margin: 0,
              letterSpacing: "-0.04em",
            }}
          >
            404
          </h1>
          <p style={{ fontSize: "1.25rem", margin: "16px 0 8px" }}>
            This page wandered off and didn&apos;t come back.
          </p>
          <p style={{ opacity: 0.7, margin: "0 0 28px" }}>
            Nothing lives at this address — but it&apos;s probably one click
            away.
          </p>
          <div
            style={{
              display: "flex",
              gap: 12,
              justifyContent: "center",
              marginBottom: 48,
            }}
          >
            <Link href="/downloads" className="btn btn-lg">
              Downloads
            </Link>
            <Link
              href="/"
              className="btn btn-lg"
              style={{ background: "none" }}
            >
              Home
            </Link>
          </div>
        </div>
        <div
          style={{
            position: "relative",
            flex: 1,
            minHeight: 280,
            width: "100%",
          }}
        >
          <CharacterPool />
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
