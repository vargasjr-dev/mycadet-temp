/// <reference types="vite/client" />

declare global {
  interface ImportMetaEnv {
    /** Stripe publishable key for payment forms. Injected by CI/CD pipeline. */
    readonly VITE_STRIPE_PUBLISHABLE_KEY?: string;
    /** App version stamp for diagnostic reporting. */
    readonly VITE_APP_VERSION?: string;
    /** Release channel this bundle was built as. `"preview"` or stable otherwise. */
    readonly VITE_CHANNEL?: string;
    /**
     * Override for the live-voice tunnel host (no scheme), e.g. `localhost:8501`
     * for a local `vel up` tunnel. When unset the host is derived at runtime from
     * the cloud host (`tunnel.mycadet.ai`, `tunnel-{env}.mycadet.ai`). See
     * `domains/chat/voice/live-voice/connection.ts`.
     */
    readonly VITE_TUNNEL_HOST?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  interface Window {
    /** Feature flag overrides injected by Electron preload or CLI script. */
    /** Runtime config injected by the shell (Electron preload, CLI, etc.). */
    /** Raw host-injected config; `readInjectedConfig` is the parse boundary. */
    __CADET_CONFIG__?: unknown;
  }
}

export {};
