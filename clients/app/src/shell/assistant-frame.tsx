"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AssistantNavigationSchema,
  HostNavigationSchema,
  HostProxyForwardSchema,
  ShareFeedbackRequestSchema,
} from "../assistant/resolution-contract";

export interface AssistantFrameProps {
  onNavigate(path: string, options: { replace: boolean }): void;
  title: string;
  onShareFeedback?: () => void;
}

const mount = "/web";

function frameUrl(): string {
  return new URL(
    `${mount}${location.pathname}${location.search}${location.hash}`,
    window.location.origin,
  ).href;
}

export function AssistantFrame({
  onNavigate,
  onShareFeedback,
  title,
}: AssistantFrameProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [src] = useState(frameUrl);
  const currentPath = useRef(src);
  const frameOrigin = useMemo(() => window.location.origin, []);
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (
        event.source !== ref.current?.contentWindow ||
        event.origin !== frameOrigin
      ) {
        return;
      }
      if (ShareFeedbackRequestSchema.safeParse(event.data).success) {
        onShareFeedback?.();
        return;
      }
      const forward = HostProxyForwardSchema.safeParse(event.data);
      if (forward.success) {
        window.cadet?.hostProxy?.forward(forward.data.message);
        return;
      }
      const message = AssistantNavigationSchema.safeParse(event.data);
      if (!message.success) {
        return;
      }
      const path = message.data.path;
      if (path === currentPath.current) {
        return;
      }
      // The frame may only steer its own url space: the mount prefix is the
      // frame's home, so anything else (host routes, protocol-relative,
      // traversal) never reaches the host router.
      if (!path.startsWith(`${mount}/`) || path.includes("\\")) {
        return;
      }
      if (
        path
          .split(/[?#]/)[0]
          .split("/")
          .some((part) => part === "." || part === "..")
      ) {
        return;
      }
      currentPath.current = path;
      const target = path.slice(mount.length) || "/";
      onNavigate(target, { replace: message.data.nav === "replace" });
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [frameOrigin, onNavigate, onShareFeedback]);

  // The frame's HOST-navigation requests: surfaces that live outside the
  // frame's url space (the account area — e.g. the Doctor page) but that
  // the assistant bundle must be able to open. Only /account/* paths are
  // honored, so a compromised frame still cannot steer the host chrome.
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (
        event.source !== ref.current?.contentWindow ||
        event.origin !== frameOrigin
      ) {
        return;
      }
      const message = HostNavigationSchema.safeParse(event.data);
      if (!message.success) {
        return;
      }
      const path = message.data.path;
      if (!path.startsWith("/account/") || path.includes("\\")) {
        return;
      }
      onNavigate(path, { replace: false });
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [frameOrigin, onNavigate]);

  useEffect(() => {
    const next = frameUrl();
    if (next !== currentPath.current) {
      currentPath.current = next;
      ref.current?.contentWindow?.postMessage(
        { source: "mycadet-web-parent-nav", path: next },
        frameOrigin,
      );
    }
  }, [location, frameOrigin]);

  return (
    <iframe
      ref={ref}
      src={src}
      onLoad={() =>
        ref.current?.contentWindow?.postMessage(
          { source: "mycadet-web-parent-nav", path: currentPath.current },
          frameOrigin,
        )
      }
      title={title}
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      allow="microphone; camera; clipboard-write"
      style={{ width: "100%", height: "100%", minHeight: "100dvh", border: 0 }}
    />
  );
}
