import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import * as reader from "../contacts/guardian-delivery-reader.js";
import {
  getGuardianBinding,
  isGuardian,
  isGuardianBoundForChannel,
} from "./channel-verification-service.js";

// Gateway guardian-delivery list drives both getGuardianBinding and isGuardian:
// null = couldn't determine, [] = authoritative unbound, one active entry =
// bound. Tests set this to mirror the gateway-owned ACL state.
let mockGuardianList: GuardianDelivery[] | null = [];
const freshCalls: Array<{ channelTypes?: string[] } | undefined> = [];
const cachedCalls: Array<{ channelTypes?: string[] } | undefined> = [];

beforeEach(() => {
  mockGuardianList = [];
  cachedCalls.length = 0;
  freshCalls.length = 0;
  spyOn(reader, "getGuardianDelivery").mockImplementation(async (input) => {
    cachedCalls.push(input);
    return mockGuardianList;
  });
  spyOn(reader, "getGuardianDeliveryFresh").mockImplementation(
    async (input) => {
      freshCalls.push(input);
      return mockGuardianList;
    },
  );
});
afterEach(() => mock.restore());
const TELEGRAM_DELIVERY: GuardianDelivery = {
  channelType: "telegram",
  contactId: "contact-1",
  principalId: "principal-1",
  displayName: "Guardian",
  address: "guardian-handle",
  externalChatId: "chat-1",
  status: "active",
  verifiedAt: 1700,
};

describe("getGuardianBinding", () => {
  test("filters delivery by the requested channel type", async () => {
    await getGuardianBinding("asst-1", "telegram");
    expect(cachedCalls).toEqual([{ channelTypes: ["telegram"] }]);
  });

  test("returns null when no guardian is bound", async () => {
    mockGuardianList = [];
    expect(await getGuardianBinding("asst-1", "telegram")).toBeNull();
  });

  test("returns null when the gateway is unreachable", async () => {
    mockGuardianList = null;
    expect(await getGuardianBinding("asst-1", "telegram")).toBeNull();
  });

  test("synthesizes the binding from the gateway delivery", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];

    const binding = await getGuardianBinding("asst-1", "telegram");

    expect(binding).not.toBeNull();
    expect(binding?.assistantId).toBe("asst-1");
    expect(binding?.channel).toBe("telegram");
    expect(binding?.id).toBe("contact-1");
    expect(binding?.guardianPrincipalId).toBe("principal-1");
    expect(binding?.guardianExternalUserId).toBe("guardian-handle");
    expect(binding?.guardianDeliveryChatId).toBe("chat-1");
    expect(binding?.verifiedAt).toBe(1700);
    expect(binding?.status).toBe("active");
    expect(binding?.verifiedVia).toBe("verified");
  });

  test("a missing principal surfaces as null (unresolved), never an empty string", async () => {
    mockGuardianList = [
      {
        channelType: "telegram",
        contactId: "contact-2",
        address: "addr",
        status: "active",
      },
    ];

    const binding = await getGuardianBinding("asst-1", "telegram");

    expect(binding?.guardianPrincipalId).toBeNull();
    expect(binding?.guardianDeliveryChatId).toBe("");
    expect(binding?.verifiedAt).toBe(0);
  });

  test("ignores deliveries for a different channel", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];
    expect(await getGuardianBinding("asst-1", "phone")).toBeNull();
  });
});

describe("isGuardian", () => {
  test("returns true when the address matches the gateway guardian", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];
    expect(await isGuardian("asst-1", "telegram", "guardian-handle")).toBe(
      true,
    );
  });

  test("compares case-insensitively", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];
    expect(await isGuardian("asst-1", "telegram", "GUARDIAN-HANDLE")).toBe(
      true,
    );
  });

  test("returns false for a non-matching address", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];
    expect(await isGuardian("asst-1", "telegram", "someone-else")).toBe(false);
  });

  test("returns false when no guardian is bound", async () => {
    mockGuardianList = [];
    expect(await isGuardian("asst-1", "telegram", "guardian-handle")).toBe(
      false,
    );
  });

  test("returns false when the gateway is unreachable", async () => {
    mockGuardianList = null;
    expect(await isGuardian("asst-1", "telegram", "guardian-handle")).toBe(
      false,
    );
  });
});

it("guardianPrincipalId is typed as string | null in GuardianBinding, and reads never coerce null to ''", () => {
  const source = readFileSync(
    join(import.meta.dir, "channel-verification-service.ts"),
    "utf-8",
  );

  // Extract the GuardianBinding interface block
  const ifaceStart = source.indexOf("export interface GuardianBinding");
  expect(ifaceStart).toBeGreaterThan(-1);

  const blockStart = source.indexOf("{", ifaceStart);
  let braceDepth = 0;
  let blockEnd = blockStart;
  for (let i = blockStart; i < source.length; i++) {
    if (source[i] === "{") {
      braceDepth++;
    }
    if (source[i] === "}") {
      braceDepth--;
    }
    if (braceDepth === 0) {
      blockEnd = i + 1;
      break;
    }
  }
  const block = source.slice(blockStart, blockEnd);

  const principalLine = block
    .split("\n")
    .find((l) => l.includes("guardianPrincipalId"));
  expect(
    principalLine,
    "Expected to find guardianPrincipalId in GuardianBinding",
  ).toBeDefined();

  // Must be `guardianPrincipalId: string | null` — a gateway guardian row
  // with no principal is UNRESOLVED. Callers repair via the cadet anchor
  // or fail closed; a plain `string` type invites `?? ""` coercion, which
  // creates undecidable guardian requests (LUM-2665).
  expect(
    principalLine!.includes("string | null") ||
      principalLine!.includes("null | string"),
    "guardianPrincipalId must be typed `string | null` in GuardianBinding " +
      "so a missing gateway principal surfaces as unresolved. " +
      `Found: "${principalLine!.trim()}"`,
  ).toBe(true);

  // The synthesizing read must never mask a missing principal as "".
  const serviceSource = readFileSync(
    join(import.meta.dir, "channel-verification-service.ts"),
    "utf-8",
  );
  expect(
    serviceSource.includes('principalId ?? ""'),
    "getGuardianBinding must not coerce a missing gateway principal to " +
      '"" — surface null and let callers repair or fail closed.',
  ).toBe(false);
});

describe("isGuardianBoundForChannel", () => {
  test("reads fresh so a stale cached empty list can't mask a present guardian", async () => {
    await isGuardianBoundForChannel("telegram");
    expect(freshCalls).toEqual([{ channelTypes: ["telegram"] }]);
  });

  test("returns false when no guardian is bound", async () => {
    mockGuardianList = [];
    expect(await isGuardianBoundForChannel("telegram")).toBe(false);
  });

  test("returns true when a guardian is bound", async () => {
    mockGuardianList = [TELEGRAM_DELIVERY];
    expect(await isGuardianBoundForChannel("telegram")).toBe(true);
  });

  test("null list (gateway unreachable) is treated as bound", async () => {
    mockGuardianList = null;
    expect(await isGuardianBoundForChannel("telegram")).toBe(true);
  });

  test("gateway resolver error (null, not []) is treated as bound — no duplicate", async () => {
    // A gateway-side DB/resolver error now reaches the reader as null (the
    // handler no longer swallows it into an empty list), so the guard's
    // null fail-safe applies and reports bound instead of mis-reading the
    // error as "no guardian" and allowing a duplicate binding.
    mockGuardianList = null;
    expect(await isGuardianBoundForChannel("telegram")).toBe(true);
  });

  test("genuine empty ([], not null) reports unbound so first-bind is allowed", async () => {
    mockGuardianList = [];
    expect(await isGuardianBoundForChannel("telegram")).toBe(false);
  });
});
