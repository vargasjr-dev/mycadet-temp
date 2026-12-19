import { describe, expect, test } from "bun:test";

import {
  parseResearchResultStreaming,
  pluginDisplayName,
} from "@/utils/research-facts";

describe("parseResearchResultStreaming - plugins install list", () => {
  test("parses the top-level plugins array", () => {
    const text = JSON.stringify({
      claims: [],
      suggestions: [{ suggestion: "a", prompt: "a" }],
      plugins: ["marketing-expert", "admin-copilot"],
    });

    const { plugins } = parseResearchResultStreaming(text);

    expect(plugins).toEqual(["marketing-expert", "admin-copilot"]);
  });

  test("defaults to an empty array when the key is absent", () => {
    const text = JSON.stringify({
      claims: [],
      suggestions: [
        { suggestion: "I'll plan your trip", prompt: "Plan my trip" },
      ],
    });

    const { plugins } = parseResearchResultStreaming(text);

    expect(plugins).toEqual([]);
  });

  test("trims, de-dupes, and drops blank or non-string entries", () => {
    const text = JSON.stringify({
      suggestions: [{ suggestion: "a", prompt: "a" }],
      plugins: ["  admin-copilot  ", "admin-copilot", "   ", 7, "growth-coach"],
    });

    const { plugins } = parseResearchResultStreaming(text);

    expect(plugins).toEqual(["admin-copilot", "growth-coach"]);
  });

  test("is honored as soon as its array closes, before the payload completes", () => {
    const partial =
      '{ "plugins": ["github", "marketing-expert"], "claims": [ { "claim": "Founder';

    const { plugins, pluginsResolved, complete } =
      parseResearchResultStreaming(partial);

    expect(complete).toBe(false);
    expect(pluginsResolved).toBe(true);
    expect(plugins).toEqual(["github", "marketing-expert"]);
  });

  test("a closed-but-empty array is resolved (the model picked none)", () => {
    const partial = '{ "plugins": [], "claims": [ { "claim": "Founder';

    const { plugins, pluginsResolved } = parseResearchResultStreaming(partial);

    expect(pluginsResolved).toBe(true);
    expect(plugins).toEqual([]);
  });

  test("a still-open plugins array is unresolved (avoids a truncated name)", () => {
    // Half-written array, no closing `]`: acting on it could install a truncated
    // name, so it stays empty AND unresolved until the array terminates.
    const partial = '{ "plugins": [ "marketing-exp';

    const { plugins, pluginsResolved } = parseResearchResultStreaming(partial);

    expect(plugins).toEqual([]);
    expect(pluginsResolved).toBe(false);
  });

  test("plugins are unresolved before the array appears", () => {
    const partial = '{ "claims": [ { "claim": "Founder';

    const { pluginsResolved } = parseResearchResultStreaming(partial);

    expect(pluginsResolved).toBe(false);
  });
});

describe("parseResearchResultStreaming - completeness signal", () => {
  test("a fully-formed payload is complete and keeps every suggestion", () => {
    const text = JSON.stringify({
      claims: [{ claim: "Founder", confidence: "confident", sources: [] }],
      suggestions: [
        { suggestion: "one", prompt: "one" },
        { suggestion: "two", prompt: "two" },
        { suggestion: "three", prompt: "three" },
        { suggestion: "four", prompt: "four" },
      ],
    });

    const { suggestions, complete } = parseResearchResultStreaming(text);

    expect(complete).toBe(true);
    expect(suggestions).toHaveLength(4);
  });

  test("a payload buried in surrounding prose still parses complete", () => {
    const text =
      "Here is what I found:\n" +
      JSON.stringify({
        suggestions: [
          { suggestion: "a", prompt: "a" },
          { suggestion: "b", prompt: "b" },
        ],
      }) +
      "\nLet me know!";

    const { suggestions, complete } = parseResearchResultStreaming(text);

    expect(complete).toBe(true);
    expect(suggestions).toHaveLength(2);
  });

  test("a still-streaming payload is reported incomplete", () => {
    const partial =
      '{ "claims": [], "suggestions": [ { "suggestion": "first", "prompt": "first" }, { "suggestion": "sec';

    const { suggestions, complete } = parseResearchResultStreaming(partial);

    expect(complete).toBe(false);
    expect(suggestions).toHaveLength(1);
  });

  test("escaped quotes inside a value survive the whole-payload parse", () => {
    const text = JSON.stringify({
      suggestions: [
        { suggestion: 'I\'ll track your "sends"', prompt: "Track my sends." },
        { suggestion: "I'll plan your week", prompt: "Plan my week." },
      ],
    });

    const { suggestions, complete } = parseResearchResultStreaming(text);

    expect(complete).toBe(true);
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]?.suggestion).toBe('I\'ll track your "sends"');
  });
});

describe("parseResearchResultStreaming - claim evidence guards", () => {
  const payload = (claims: unknown[]): string =>
    JSON.stringify({ claims, suggestions: [] });

  test("downgrades a sourceless confident claim to maybe", () => {
    const { claims } = parseResearchResultStreaming(
      payload([{ claim: "Founder", confidence: "confident", sources: [] }]),
    );

    expect(claims).toEqual([
      { claim: "Founder", confidence: "maybe", sources: [] },
    ]);
  });

  test("keeps confident when real sources are attached", () => {
    const { claims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Founder",
          confidence: "confident",
          sources: ["https://linkedin.com/in/example-user"],
        },
      ]),
    );

    expect(claims[0]?.confidence).toBe("confident");
  });

  test("leaves sourceless maybe and guessing tiers untouched", () => {
    const { claims } = parseResearchResultStreaming(
      payload([
        { claim: "Based in Boulder", confidence: "maybe", sources: [] },
        { claim: "Into climbing", confidence: "guessing", sources: [] },
      ]),
    );

    expect(claims.map((c) => c.confidence)).toEqual(["maybe", "guessing"]);
  });

  test("drops a claim backed only by people-search aggregators", () => {
    const { claims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Lives in Dallas",
          confidence: "confident",
          sources: [
            "https://www.spokeo.com/example-user",
            "https://profiles.beenverified.com/example-user",
          ],
        },
        {
          claim: "Founder",
          confidence: "confident",
          sources: ["https://linkedin.com/in/example-user"],
        },
      ]),
    );

    expect(claims).toEqual([
      {
        claim: "Founder",
        confidence: "confident",
        sources: ["https://linkedin.com/in/example-user"],
      },
    ]);
  });

  test("strips aggregator URLs from a mixed source list, keeping the claim", () => {
    const { claims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Engineer at Acme",
          confidence: "confident",
          sources: [
            "https://instantcheckmate.com/example-user",
            "https://acme.example.com/team",
          ],
        },
      ]),
    );

    expect(claims).toEqual([
      {
        claim: "Engineer at Acme",
        confidence: "confident",
        sources: ["https://acme.example.com/team"],
      },
    ]);
  });

  test("guards apply on the streaming path too", () => {
    // Claims surface mid-stream through the same mapper, so a half-delivered
    // payload must never flash an aggregator-only claim before settling.
    const partial =
      '{ "claims": [ { "claim": "Lives in Dallas", "confidence": "confident", "sources": ["https://spokeo.com/x"] }, { "claim": "Founder", "confidence": "confident", "sources": [] }, { "claim": "half-writ';

    const { claims, complete } = parseResearchResultStreaming(partial);

    expect(complete).toBe(false);
    expect(claims).toEqual([
      { claim: "Founder", confidence: "maybe", sources: [] },
    ]);
  });
});

describe("parseResearchResultStreaming - dropped aggregator-only claims", () => {
  const payload = (claims: unknown[]): string =>
    JSON.stringify({ claims, suggestions: [] });

  test("an all-aggregator payload leaves claims empty", () => {
    // Every source is a people-search directory, so nothing survives onto the
    // card. The results step must treat this as empty, not as "found about you".
    const { claims, droppedClaims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Lives in Dallas",
          confidence: "confident",
          sources: [
            "https://www.spokeo.com/example-user",
            "https://profiles.beenverified.com/example-user",
          ],
        },
        {
          claim: "Works at Acme",
          confidence: "maybe",
          sources: ["https://whitepages.com/example-user"],
        },
      ]),
    );

    expect(claims).toEqual([]);
    expect(droppedClaims).toEqual(["Lives in Dallas", "Works at Acme"]);
  });

  test("surfaces an aggregator-only claim's text in droppedClaims", () => {
    // The claim is hidden from the card AND reported as dropped, so the flow can
    // scrub the wrong-person fact from the assistant's memory (not just hide it).
    const { claims, droppedClaims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Lives in Dallas",
          confidence: "confident",
          sources: [
            "https://www.spokeo.com/example-user",
            "https://profiles.beenverified.com/example-user",
          ],
        },
        {
          claim: "Founder",
          confidence: "confident",
          sources: ["https://linkedin.com/in/example-user"],
        },
      ]),
    );

    expect(claims.map((c) => c.claim)).toEqual(["Founder"]);
    expect(droppedClaims).toEqual(["Lives in Dallas"]);
  });

  test("a claim with a real source beside an aggregator is kept, not dropped", () => {
    const { claims, droppedClaims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Engineer at Acme",
          confidence: "confident",
          sources: [
            "https://instantcheckmate.com/example-user",
            "https://acme.example.com/team",
          ],
        },
      ]),
    );

    expect(claims.map((c) => c.claim)).toEqual(["Engineer at Acme"]);
    expect(droppedClaims).toEqual([]);
  });

  test("a sourceless claim is kept, never dropped", () => {
    const { claims, droppedClaims } = parseResearchResultStreaming(
      payload([
        { claim: "Into climbing", confidence: "guessing", sources: [] },
      ]),
    );

    expect(claims.map((c) => c.claim)).toEqual(["Into climbing"]);
    expect(droppedClaims).toEqual([]);
  });

  test("tracks drops on the streaming path too", () => {
    // The hidden drop must be tracked even before the payload closes, so a
    // mid-stream skip-to-suggestions still scrubs it from memory.
    const partial =
      '{ "claims": [ { "claim": "Lives in Dallas", "confidence": "confident", "sources": ["https://spokeo.com/x"] }, { "claim": "Founder", "confidence": "confident", "sources": [] }, { "claim": "half-writ';

    const { claims, droppedClaims, complete } =
      parseResearchResultStreaming(partial);

    expect(complete).toBe(false);
    expect(claims.map((c) => c.claim)).toEqual(["Founder"]);
    expect(droppedClaims).toEqual(["Lives in Dallas"]);
  });

  test("droppedClaims is empty when nothing was dropped", () => {
    const { droppedClaims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Founder",
          confidence: "confident",
          sources: ["https://linkedin.com/in/example-user"],
        },
      ]),
    );

    expect(droppedClaims).toEqual([]);
  });

  test("a claim shown with a real source is not also reported as dropped", () => {
    const { claims, droppedClaims } = parseResearchResultStreaming(
      payload([
        {
          claim: "Founder of Acme",
          confidence: "confident",
          sources: ["https://linkedin.com/in/example-user"],
        },
        {
          claim: "Founder of Acme",
          confidence: "confident",
          sources: ["https://www.spokeo.com/example-user"],
        },
      ]),
    );

    expect(claims.map((c) => c.claim)).toEqual(["Founder of Acme"]);
    expect(droppedClaims).toEqual([]);
  });
});

describe("pluginDisplayName", () => {
  test("title-cases a hyphenated install name", () => {
    expect(pluginDisplayName("marketing-expert")).toBe("Marketing Expert");
  });

  test("handles underscores and extra whitespace", () => {
    expect(pluginDisplayName("admin_copilot")).toBe("Admin Copilot");
    expect(pluginDisplayName("  growth   coach ")).toBe("Growth Coach");
  });

  test("leaves a single word capitalized", () => {
    expect(pluginDisplayName("recruiter")).toBe("Recruiter");
  });

  test("returns an empty string for blank input", () => {
    expect(pluginDisplayName("   ")).toBe("");
    expect(pluginDisplayName("")).toBe("");
  });
});
