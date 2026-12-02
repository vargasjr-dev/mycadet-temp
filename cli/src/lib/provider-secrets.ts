import type { LlmProviderId } from "@mycadet/local-mode";
import {
  formatProviderName,
  LLM_PROVIDER_ENV_VAR_NAMES,
  promptSecret,
} from "@mycadet/local-mode";
import { PROVIDER_PICK_ORDER } from "@mycadet/shared/providers/llm-catalog";

function createLineReader(input: NodeJS.ReadStream): {
  readLine(): Promise<string>;
  dispose(): void;
} {
  let buffered = "";
  const queuedLines: string[] = [];
  let waitingResolve: ((line: string) => void) | null = null;
  // Ctrl-D (EOF) fires "end" with no trailing newline, so a pending read
  // would otherwise wait forever. Treat EOF as a blank line: any read
  // already waiting, and every read requested afterward, resolves to "".
  let ended = false;

  const onData = (chunk: Buffer | string): void => {
    buffered += chunk.toString();
    let newlineIndex: number;
    while ((newlineIndex = buffered.search(/[\r\n]/)) !== -1) {
      const terminatorLength =
        buffered[newlineIndex] === "\r" && buffered[newlineIndex + 1] === "\n"
          ? 2
          : 1;
      const line = buffered.slice(0, newlineIndex);
      buffered = buffered.slice(newlineIndex + terminatorLength);

      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = null;
        resolve(line);
      } else {
        queuedLines.push(line);
      }
    }
  };

  const onEnd = (): void => {
    ended = true;
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = null;
      resolve("");
    }
  };

  input.resume();
  input.on("data", onData);
  input.on("end", onEnd);

  return {
    readLine(): Promise<string> {
      const queued = queuedLines.shift();
      if (queued !== undefined) {
        return Promise.resolve(queued);
      }
      if (ended) {
        return Promise.resolve("");
      }
      return new Promise((resolve) => {
        waitingResolve = resolve;
      });
    },
    dispose(): void {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.pause();
    },
  };
}

export async function promptLine(
  prompt: string,
  streams: {
    input?: NodeJS.ReadStream;
    output?: NodeJS.WriteStream;
  } = {},
): Promise<string> {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;

  output.write(prompt);

  const reader = createLineReader(input);
  try {
    return await reader.readLine();
  } finally {
    reader.dispose();
  }
}

export interface PromptProviderChoiceOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  choices?: readonly LlmProviderId[];
}

export interface ShouldPromptForHatchProviderOptions {
  setupProviderCredentials: boolean;
  hasProviderApiKey: boolean;
  stdinIsTTY: boolean | undefined;
}

export function shouldPromptForHatchProvider(
  options: ShouldPromptForHatchProviderOptions,
): boolean {
  return (
    options.setupProviderCredentials &&
    !options.hasProviderApiKey &&
    !!options.stdinIsTTY
  );
}

// Resolves choices[0] on blank input: Enter takes the top-ranked default.
export async function promptProviderChoice(
  options: PromptProviderChoiceOptions = {},
): Promise<LlmProviderId | null> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const choices = options.choices ?? PROVIDER_PICK_ORDER;

  output.write("No LLM provider detected. Choose:\n\n");
  choices.forEach((provider, index) => {
    const suffix = index === 0 ? " (default)" : "";
    output.write(`  ${index + 1}) ${formatProviderName(provider)}${suffix}\n`);
  });
  output.write("\n");

  const defaultLabel = formatProviderName(choices[0]);
  const reader = createLineReader(input);
  try {
    for (;;) {
      output.write(
        `Enter a number (1-${choices.length}), or press Enter to keep the default (${defaultLabel}): `,
      );
      const answer = (await reader.readLine()).trim();

      if (answer === "") {
        return choices[0];
      }

      if (/^\d+$/.test(answer)) {
        const index = Number(answer);
        if (index >= 1 && index <= choices.length) {
          return choices[index - 1];
        }
      }

      output.write(
        `Please enter a number between 1 and ${choices.length}, or press Enter to skip.\n`,
      );
    }
  } finally {
    reader.dispose();
  }
}

/**
 * Collects the provider's API key from the user immediately after they pick
 * the provider, so the two prompts sit back-to-back instead of straddling
 * the (now quiet) startup logs. Returns undefined when there is nothing to
 * collect (keyless managed-connection providers, keys already in the
 * environment, non-interactive terminals); returns the trimmed answer —
 * possibly "" for an empty one — when the user was asked, so an empty
 * answer warns once instead of re-prompting after startup.
 */
export async function collectProviderApiKey(
  provider: LlmProviderId,
): Promise<string | undefined> {
  const envVarName = LLM_PROVIDER_ENV_VAR_NAMES[provider];
  if (!envVarName) return undefined;
  const envValue = process.env[envVarName]?.trim();
  if (envValue) return undefined;
  if (!process.stdin.isTTY) return undefined;
  return (
    await promptSecret(
      `Enter your ${formatProviderName(provider)} API key (${envVarName}): `,
    )
  ).trim();
}
