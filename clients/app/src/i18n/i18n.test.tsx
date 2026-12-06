import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { SupportedLocale } from "@app/i18n/supported-locales";

import { beforeAll } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { i18next } from "@app/i18n/instance";
import { WelcomeScreenCopy } from "@app/components/auth-welcome-screen";
import { RootHydrateFallback } from "@app/components/root-hydrate-fallback";
import { t, Trans, useTranslation } from "@app/i18n";

let preferred: string[] = [];
mock.module("@app/i18n/system-locale", () => ({
  systemLocales: () => preferred,
}));

const { changeLocale, formatLocale, initI18n, resolveInitialLocale } =
  await import("@app/i18n/i18n");
const LOCALE_KEY = "device:locale";

beforeEach(() => {
  preferred = [];
  localStorage.removeItem(LOCALE_KEY);
});

afterEach(() => {
  localStorage.removeItem(LOCALE_KEY);
});

describe("resolveInitialLocale", () => {
  test("prefers the stored device setting over the host", () => {
    localStorage.setItem(LOCALE_KEY, "es");
    preferred = ["en-US"];
    expect(resolveInitialLocale()).toBe("es");
  });

  test("falls back to the host preference when nothing is stored", () => {
    preferred = ["es-MX", "en"];
    expect(resolveInitialLocale()).toBe("es");
  });

  test("ignores a stored locale that is no longer shipped", () => {
    // A locale can be withdrawn between releases; a stale preference must not
    // strand the user on a catalog that no longer exists.
    localStorage.setItem(LOCALE_KEY, "fr");
    preferred = ["es"];
    expect(resolveInitialLocale()).toBe("es");
  });

  test("falls back to English when the host offers nothing supported", () => {
    preferred = ["fr-CA"];
    expect(resolveInitialLocale()).toBe("en");
  });
});

describe("initI18n", () => {
  test("reflects the locale onto the document element", async () => {
    preferred = ["es"];
    await initI18n();
    expect(document.documentElement.lang).toBe("es");
    expect(document.documentElement.dir).toBe("ltr");
  });
});

describe("formatLocale", () => {
  async function hostLanguagesUnder(
    hosts: string[],
    app: SupportedLocale,
  ): Promise<string> {
    await initI18n();
    await changeLocale(app);
    preferred = hosts;
    try {
      return formatLocale();
    } finally {
      preferred = [];
      await changeLocale("en");
    }
  }

  test("keeps the host's region when it speaks the app's language", async () => {
    expect(await hostLanguagesUnder(["en-GB"], "en")).toBe("en-GB");
    expect(await hostLanguagesUnder(["es-MX"], "es")).toBe("es-MX");
  });

  test("keeps a Chinese host tag under either Chinese catalog", async () => {
    expect(await hostLanguagesUnder(["zh-TW"], "zh")).toBe("zh-TW");
  });

  test("falls back to the app locale when the host speaks another language", async () => {
    expect(await hostLanguagesUnder(["de-DE"], "en")).toBe("en");
  });

  test("reads past the host's first language to the app's own", async () => {
    // A device that leads with English while the app runs in Spanish still
    // states a Spanish region, and that is the one to format in.
    expect(await hostLanguagesUnder(["en-US", "es-MX"], "es")).toBe("es-MX");
  });

  test("falls back to the app locale for a tag Intl cannot parse", async () => {
    // A POSIX environment reports `C`, some shells report an underscored
    // `en_US`, and a truncated tag reaches the region check intact. Handing
    // any of them to Intl throws RangeError inside a formatter.
    expect(await hostLanguagesUnder(["C"], "en")).toBe("en");
    expect(await hostLanguagesUnder(["en_US"], "en")).toBe("en");
    expect(await hostLanguagesUnder(["en-1"], "en")).toBe("en");
  });

  test("reads past a malformed tag to the next one in the app's language", async () => {
    // The malformed entry leads the list and speaks the app's language, so a
    // search that validated only its own pick would stop there and never
    // reach the region the device actually states.
    expect(await hostLanguagesUnder(["en-1", "en-GB"], "en")).toBe("en-GB");
  });
});

// merged from clients/app/src/i18n/independence.test.tsx
const independence__webI18next = createInstance();
beforeAll(async () => {
  await independence__webI18next.init({
    lng: "en",
    fallbackLng: "en",
    defaultNS: "common",
    resources: {
      en: {
        common: {
          aboutPage: { version: "Web copy" },
          rootHydrateFallback: { loadingAria: "Loading" },
        },
      },
    },
  });
});

function IndependenceAccountCopy() {
  const { t } = useTranslation("account");
  return (
    <>
      <span>{t("signupScreen.haveAccountPrompt")}</span>
      <Trans ns="common" i18nKey="aboutPage.version" />
    </>
  );
}

afterEach(async () => {
  cleanup();
  await changeLocale("en");
  await independence__webI18next.changeLanguage("en");
  localStorage.removeItem("device:locale");
});

test("app hooks and Trans use app language even inside a web provider", async () => {
  await changeLocale("es");
  await independence__webI18next.changeLanguage("en");
  render(
    <I18nextProvider i18n={independence__webI18next}>
      <IndependenceAccountCopy />
    </I18nextProvider>,
  );
  expect(screen.getByText("Versión")).toBeDefined();
  expect(independence__webI18next.t("aboutPage.version")).toBe("Web copy");
  expect(
    screen.getByText(
      i18next.getFixedT(null, "account")("signupScreen.haveAccountPrompt"),
    ),
  ).toBeDefined();
  await independence__webI18next.changeLanguage("ru");
  // The web instance's language move leaves the app's own language alone.
  expect(t("aboutPage.version")).toBe("Versión");
});

test("app and web own separate resource stores", () => {
  i18next.addResource("en", "common", "appIsolationProbe", "App only");
  expect(i18next.getResource("en", "common", "appIsolationProbe")).toBe(
    "App only",
  );
  expect(
    independence__webI18next.getResource("en", "common", "appIsolationProbe"),
  ).toBeUndefined();
});

test("app hydration fallback uses app locale while web remains English", async () => {
  await changeLocale("es");
  await independence__webI18next.changeLanguage("en");
  render(
    <I18nextProvider i18n={independence__webI18next}>
      <RootHydrateFallback />
    </I18nextProvider>,
  );
  expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
    "Cargando",
  );
  expect(independence__webI18next.t("rootHydrateFallback.loadingAria")).toBe(
    "Loading",
  );
});

test("login welcome copy uses app language inside a web provider", async () => {
  await changeLocale("es");
  await independence__webI18next.changeLanguage("en");
  render(
    <I18nextProvider i18n={independence__webI18next}>
      <WelcomeScreenCopy>
        <button>Sign in</button>
      </WelcomeScreenCopy>
    </I18nextProvider>,
  );
  expect(screen.getByRole("heading").textContent).toBe(
    t("account:welcome.title"),
  );
  expect(screen.getByRole("heading").textContent).not.toBe("Welcome to Cadet");
});
