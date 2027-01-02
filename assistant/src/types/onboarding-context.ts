export interface OnboardingContext {
  tools: string[];
  tasks: string[];
  tone: string;
  userName?: string;
  /** The user's role / occupation, e.g. "Software Engineer". */
  occupation?: string;
  assistantName?: string;
  priorAssistants?: string[];
  googleConnected?: boolean;
  googleScopes?: string[];
  cohort?: string;
  websiteUrl?: string;
  contentSourceUrl?: string;
  /** Override the first user message content. When set during a wake-up greeting, this replaces the canned greeting. */
  initialMessage?: string;
  /** Skills selected during pre-chat onboarding. */
  skills?: string[];
  /**
   * Findings from the pre-chat onboarding research that the user explicitly
   * kept on the results screen (removed/rejected claims are excluded
   * client-side). Rendered into the persona's onboarding section so they're
   * available from the very first turn — the greeting turn is barred from
   * `recall`/file reads and would otherwise be blind to them.
   */
  researchFindings?: string[];
}
