import { createContext, useContext, type ReactNode } from "react";
import {
  useComposerConfiguration,
  type ComposerConfiguration,
} from "@/domains/chat/hooks/use-composer-configuration";

/** The identity a composer selection flow writes against. */
export interface ComposerIdentity {
  assistantId: string;
  conversationId: string | undefined;
}

const ComposerIdentityContextImpl = createContext<ComposerIdentity | null>(
  null,
);

export const ComposerIdentityContext = ComposerIdentityContextImpl;

/**
 * The identity a selection flow needs, provided alongside the configuration
 * so standalone selection hooks (use-autonomy-selection) read it from context
 * instead of threading ids through props or re-deriving them from stores that
 * can disagree with the conversation the composer is rendering.
 */
export function useComposerIdentity(): ComposerIdentity {
  const identity = useContext(ComposerIdentityContextImpl);
  if (!identity) {
    throw new Error(
      "useComposerIdentity() called outside <ComposerConfigurationProvider>.",
    );
  }
  return identity;
}

const ConfigurationContext = createContext<ComposerConfiguration | null>(null);

function ConnectedComposerConfigurationProvider({
  assistantId,
  conversationId,
  children,
}: {
  assistantId: string;
  conversationId: string | undefined;
  children: ReactNode;
}) {
  const configuration = useComposerConfiguration(assistantId, conversationId);
  return (
    <ComposerIdentityContextImpl.Provider
      value={{ assistantId, conversationId }}
    >
      <ConfigurationContext.Provider value={configuration}>
        {children}
      </ConfigurationContext.Provider>
    </ComposerIdentityContextImpl.Provider>
  );
}

export function useComposerConfigurationContext() {
  return useContext(ConfigurationContext);
}

export function ComposerConfigurationProvider({
  assistantId,
  conversationId,
  children,
}: {
  assistantId: string | null;
  conversationId: string | undefined;
  children: ReactNode;
}) {
  return assistantId ? (
    <ConnectedComposerConfigurationProvider
      assistantId={assistantId}
      conversationId={conversationId}
    >
      {children}
    </ConnectedComposerConfigurationProvider>
  ) : (
    children
  );
}
