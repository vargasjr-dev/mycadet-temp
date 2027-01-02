import { z } from "zod";

export const elephant = "decision-models/baseten-elephant-9b-latest";

async function request(stage: string, url: string | URL, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  // Never include raw token responses or request headers in trial records.
  if (!response.ok)
    throw new Error(`${stage} failed (HTTP ${response.status})`);
  return response.json();
}

export function checkDecisionAuth(env = process.env) {
  if (env.GITHUB_ACTIONS === "true") {
    if (!env.BASETEN_WORKLOAD_IDENTITY_TRUST_RULE_ID)
      throw new Error(
        "Set BASETEN_WORKLOAD_IDENTITY_TRUST_RULE_ID for the Evals workflow.",
      );
    if (
      !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    )
      throw new Error(
        "Baseten grading requires id-token: write in GitHub Actions.",
      );
  } else if (!env.BASETEN_API_KEY?.trim()) {
    throw new Error(
      "Set BASETEN_API_KEY to grade decision checks with Elephant.",
    );
  }
}

// Request credentials only when the reply is ready. A cold trial can take
// longer than the lifetime of an access token.
export async function decisionToken(env = process.env) {
  checkDecisionAuth(env);
  if (env.GITHUB_ACTIONS !== "true") return env.BASETEN_API_KEY!.trim();
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
  url.searchParams.set("audience", "https://api.baseten.co");
  const jwt = await request("GitHub OIDC", url, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const token = await request(
    "Baseten token exchange",
    "https://api.baseten.co/v1/auth/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        subject_token: z.object({ value: z.string().min(1) }).parse(jwt).value,
        audience: env.BASETEN_WORKLOAD_IDENTITY_TRUST_RULE_ID,
      }),
    },
  );
  return z.object({ access_token: z.string().min(1) }).parse(token)
    .access_token;
}

const decisionResponse = z.object({
  answers: z.record(
    z.string(),
    z.object({
      type: z.literal("noul"),
      noul: z.number().min(0).max(1),
    }),
  ),
});

export async function decide(reply: string, questions: Record<string, string>) {
  const token = await decisionToken();
  const data = await request(
    "Elephant",
    "https://inference.baseten.co/v1/systemone",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: elephant,
        state: { reply },
        questions: Object.fromEntries(
          Object.entries(questions).map(([id, instructions]) => [
            id,
            { type: "noul", instructions },
          ]),
        ),
      }),
    },
  );
  const { answers } = decisionResponse.parse(data);
  for (const id of Object.keys(questions)) {
    if (!answers[id]) throw new Error(`Elephant omitted answer ${id}`);
  }
  return answers;
}
