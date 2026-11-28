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
