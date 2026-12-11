import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveConfigDir } from "@mycadet/local-mode";
import { z } from "zod";

const USERNAME = "cadet";
const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_SECONDS = 5 * 60;
const SESSION = "__Host-cadet-edge-session";
const STATE = "__Host-cadet-edge-state";
const CALLBACK = "/_cadet/auth/callback";
const AuthRecord = z.object({
  passwordHash: z.string().regex(/^[a-f0-9]{64}$/),
  sessionKey: z.string().regex(/^[a-f0-9]{64}$/),
});

export type AppAuthorizer = (request: Request) => Promise<Request | Response>;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function same(a: string, b: string): boolean {
  return timingSafeEqual(
    Buffer.from(hash(a), "hex"),
    Buffer.from(hash(b), "hex"),
  );
}

export const appAuthProviderSchema = z.enum(["local", "workos"]);
export type AppAuthProvider = z.infer<typeof appAuthProviderSchema>;

export function appAuthSettings(
  provider = process.env.CADET_APP_AUTH_PROVIDER ?? "local",
) {
  if (provider === "local") return { provider } as const;
  if (provider !== "workos")
    throw new Error("CADET_APP_AUTH_PROVIDER must be local or workos.");
  const {
    WORKOS_CLIENT_ID: clientId,
    WORKOS_API_KEY: apiKey,
    CADET_APP_WORKOS_USER_ID: userId,
    CADET_APP_PUBLIC_URL: publicUrl,
  } = process.env;
  if (!clientId || !apiKey || !userId || !publicUrl) {
    throw new Error(
      "WorkOS app auth requires WORKOS_CLIENT_ID, WORKOS_API_KEY, CADET_APP_WORKOS_USER_ID and CADET_APP_PUBLIC_URL.",
    );
  }
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new Error("CADET_APP_PUBLIC_URL must be an HTTPS origin.");
  }
  return { provider, clientId, apiKey, userId, origin: url.origin } as const;
}

function authPath(): string {
  return join(resolveConfigDir(), "app-server-auth.json");
}

function readCredentials() {
  return AuthRecord.parse(JSON.parse(readFileSync(authPath(), "utf8")));
}

export function resetAppCredentials(): void {
  const file = authPath();
  const temp = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  const password = randomBytes(24).toString("base64url");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(
      temp,
      JSON.stringify({
        passwordHash: hash(password),
        sessionKey:
          readExistingCredentials()?.sessionKey ??
          randomBytes(32).toString("hex"),
      }),
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  printCredentials(password);
}

function printCredentials(password: string): void {
  console.log(`App server login: username ${USERNAME}, password ${password}`);
  console.log("Save this password. Cadet stores only its hash.");
}

function readExistingCredentials() {
  try {
    return readCredentials();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
    return undefined;
  }
}

export function initializeAppCredentials(): void {
  if (readExistingCredentials()) return;
  const password = randomBytes(24).toString("base64url");
  const file = authPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(
      file,
      JSON.stringify({
        passwordHash: hash(password),
        sessionKey: randomBytes(32).toString("hex"),
      }),
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    console.log(`App server login: username ${USERNAME}, password ${password}`);
    console.log("Save this password. Cadet stores only its hash.");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
      throw error;
    readCredentials();
  }
}

export function appAuthFingerprint(provider?: AppAuthProvider): string {
  const settings = appAuthSettings(provider);
  return hash(
    JSON.stringify({
      settings,
      ...(settings.provider === "workos"
        ? { sessionKey: readCredentials().sessionKey }
        : {}),
    }),
  );
}

function cookie(request: Request, name: string): string | undefined {
  return request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function setCookie(name: string, value: string, ttl: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttl}`;
}

function cleanRequest(request: Request): Request {
  const clean = new Request(request);
  const { headers } = clean;
  if (/^Basic /i.test(headers.get("authorization") ?? ""))
    headers.delete("authorization");
  const cookies = headers.get("cookie");
  if (cookies) {
    const remaining = cookies
      .split(";")
      .map((part) => part.trim())
      .filter(
        (part) =>
          !part.startsWith(`${SESSION}=`) && !part.startsWith(`${STATE}=`),
      );
    if (remaining.length) headers.set("cookie", remaining.join("; "));
    else headers.delete("cookie");
  }
  return clean;
}

function denied(
  status: number,
  message: string,
  extra?: Record<string, string>,
): Response {
  return new Response(message, {
    status,
    headers: { "Cache-Control": "no-store", ...extra },
  });
}

export function createAppAuthorizer(): AppAuthorizer {
  const settings = appAuthSettings();
  const credentials = readCredentials();
  const sign = (purpose: string, value: string, ttl: number) => {
    const payload = `${Date.now() + ttl * 1000}.${value}`;
    const signature = createHmac("sha256", credentials.sessionKey)
      .update(`${purpose}:${payload}`)
      .digest("hex");
    return `${payload}.${signature}`;
  };
  const verified = (purpose: string, token: string | undefined) => {
    if (!token) return undefined;
    const [expiry, value, signature, extra] = token.split(".");
    if (
      !expiry ||
      !value ||
      !signature ||
      extra !== undefined ||
      !(Number(expiry) > Date.now())
    )
      return undefined;
    const expected = createHmac("sha256", credentials.sessionKey)
      .update(`${purpose}:${expiry}.${value}`)
      .digest("hex");
    return same(signature, expected) ? value : undefined;
  };

  return async (request) => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    const host = request.headers.get("host") ?? url.host;
    const isUpgrade = request.headers.has("upgrade");
    if (isUpgrade || !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      if (
        request.headers.get("sec-fetch-site") === "cross-site" ||
        (origin !== null &&
          ![`https://${host}`, `http://${host}`].includes(origin))
      ) {
        return denied(403, "Cross-origin app request refused.");
      }
    }
    if (settings.provider === "local") {
      const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(
        request.headers.get("authorization") ?? "",
      );
      const presented = basic?.[1]
        ? Buffer.from(basic[1], "base64").toString("utf8")
        : "";
      const prefix = `${USERNAME}:`;
      if (
        presented.startsWith(prefix) &&
        same(
          hash(presented.slice(prefix.length)),
          readCredentials().passwordHash,
        )
      ) {
        return cleanRequest(request);
      }
      return denied(401, "Sign in to Cadet.", {
        "WWW-Authenticate": 'Basic realm="Cadet", charset="UTF-8"',
      });
    }

    const redirectUri = `${settings.origin}${CALLBACK}`;
    if (host !== new URL(settings.origin).host)
      return denied(403, "Use the configured Cadet app origin.");
    if (url.pathname === CALLBACK && request.method === "GET") {
      const state = verified("oauth", cookie(request, STATE));
      const code = url.searchParams.get("code");
      if (
        !state ||
        !code ||
        !same(state, url.searchParams.get("state") ?? "")
      ) {
        return denied(403, "Invalid WorkOS sign-in state.");
      }
      try {
        const result = await fetch(
          "https://api.workos.com/user_management/authenticate",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              client_id: settings.clientId,
              client_secret: settings.apiKey,
              grant_type: "authorization_code",
              code,
            }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!result.ok) return denied(403, "WorkOS sign-in failed.");
        const account = z
          .object({ user: z.object({ id: z.string() }) })
          .parse(await result.json());
        if (account.user.id !== settings.userId)
          return denied(
            403,
            "This WorkOS account cannot access this Cadet server.",
          );
        const headers = new Headers({
          Location: "/",
          "Cache-Control": "no-store",
        });
        headers.append("Set-Cookie", setCookie(STATE, "", 0));
        headers.append(
          "Set-Cookie",
          setCookie(
            SESSION,
            sign("session", hash(settings.userId), SESSION_SECONDS),
            SESSION_SECONDS,
          ),
        );
        return new Response(null, { status: 303, headers });
      } catch {
        return denied(502, "WorkOS sign-in is temporarily unavailable.");
      }
    }

    if (
      verified("session", cookie(request, SESSION)) === hash(settings.userId)
    ) {
      return cleanRequest(request);
    }
    if (
      !isUpgrade &&
      request.method === "GET" &&
      request.headers.get("accept")?.includes("text/html")
    ) {
      const state = randomBytes(32).toString("hex");
      const authorize = new URL(
        "https://api.workos.com/user_management/authorize",
      );
      authorize.search = new URLSearchParams({
        provider: "authkit",
        response_type: "code",
        client_id: settings.clientId,
        redirect_uri: redirectUri,
        state,
      }).toString();
      return new Response(null, {
        status: 303,
        headers: {
          Location: authorize.href,
          "Cache-Control": "no-store",
          "Set-Cookie": setCookie(
            STATE,
            sign("oauth", state, LOGIN_SECONDS),
            LOGIN_SECONDS,
          ),
        },
      });
    }
    return denied(401, "Sign in to Cadet with WorkOS.");
  };
}
