/**
 * CES-owned credential metadata store.
 *
 * Persists non-secret identity and policy (`allowedTools`, `allowedDomains`,
 * `injectionTemplates`, plus catalog fields) at
 * `<cesDataRoot>/metadata.json`. Secret values stay in `keys.enc`.
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { CredentialRecord } from "@mycadet/service-contracts/credential-rpc";
import { CredentialRecordSchema } from "@mycadet/service-contracts/credential-rpc";
import { z } from "zod";

import { getCesDataRoot } from "../paths.js";

const METADATA_FILENAME = "metadata.json";

const CURRENT_VERSION = 5;

const MetadataFileSchema = z.object({
  version: z.literal(CURRENT_VERSION),
  credentials: z.array(CredentialRecordSchema),
});

type MetadataFile = z.infer<typeof MetadataFileSchema>;

export function getMetadataPath(cesDataRoot: string): string {
  return join(cesDataRoot, METADATA_FILENAME);
}

export function parseCredentialAccount(
  account: string,
): { service: string; field: string } | undefined {
  const prefix = "credential/";
  if (!account.startsWith(prefix)) {
    return undefined;
  }
  const rest = account.slice(prefix.length);
  const slashIdx = rest.lastIndexOf("/");
  if (slashIdx < 1 || slashIdx === rest.length - 1) {
    return undefined;
  }
  return {
    service: rest.slice(0, slashIdx),
    field: rest.slice(slashIdx + 1),
  };
}

const INTERNAL_ACCOUNT_PREFIXES = ["oauth_connection/", "oauth_app/"];

/**
 * Runtime-managed accounts hold secrets the catalog never lists: OAuth
 * tokens and client secrets the assistant itself reads and writes by
 * their own path convention, with no tool allowlist or record card.
 */
export function isInternalCredentialAccount(account: string): boolean {
  return INTERNAL_ACCOUNT_PREFIXES.some((prefix) => account.startsWith(prefix));
}

export function accountForRecord(
  record: Pick<CredentialRecord, "service" | "field">,
): string {
  return `credential/${record.service}/${record.field}`;
}

function emptyFile(): MetadataFile {
  return { version: CURRENT_VERSION, credentials: [] };
}

export class CesMetadataStore {
  private readonly metadataPath: string;

  constructor() {
    this.metadataPath = getMetadataPath(getCesDataRoot());
  }

  getPath(): string {
    return this.metadataPath;
  }

  getByAccount(account: string): CredentialRecord | undefined {
    const parsed = parseCredentialAccount(account);
    if (!parsed) {
      return undefined;
    }
    return this.load().credentials.find(
      (record) =>
        record.service === parsed.service && record.field === parsed.field,
    );
  }

  setByAccount(account: string, record: CredentialRecord): boolean {
    const parsed = parseCredentialAccount(account);
    if (!parsed) {
      return false;
    }
    if (parsed.service !== record.service || parsed.field !== record.field) {
      return false;
    }
    const data = this.load();
    const copy: CredentialRecord = { ...record };
    const idx = data.credentials.findIndex(
      (entry) =>
        entry.service === record.service && entry.field === record.field,
    );
    if (idx === -1) {
      data.credentials.push(copy);
    } else {
      data.credentials[idx] = copy;
    }
    this.save(data);
    return true;
  }

  deleteByAccount(account: string): "deleted" | "not-found" | "error" {
    const parsed = parseCredentialAccount(account);
    if (!parsed) {
      return "error";
    }
    const data = this.load();
    const idx = data.credentials.findIndex(
      (entry) =>
        entry.service === parsed.service && entry.field === parsed.field,
    );
    if (idx === -1) {
      return "not-found";
    }
    data.credentials.splice(idx, 1);
    this.save(data);
    return "deleted";
  }

  /**
   * Guarantee a metadata entry exists for `account`, minting a default record
   * when absent.
   *
   * This is the store-side half of the set-credential invariant: a secret in
   * `keys.enc` with no `metadata.json` entry is unreadable through the
   * catalog (list/get-record), so a bare secret write must never leave the
   * vault in that state. Existing records are left untouched — policy
   * updates go through `set_credential_record`.
   */
  ensureForAccount(account: string): boolean {
    const parsed = parseCredentialAccount(account);
    if (!parsed) {
      return false;
    }
    const data = this.load();
    const exists = data.credentials.some(
      (entry) =>
        entry.service === parsed.service && entry.field === parsed.field,
    );
    if (exists) {
      return true;
    }
    const now = Date.now();
    data.credentials.push({
      credentialId: randomUUID(),
      service: parsed.service,
      field: parsed.field,
      allowedTools: [],
      allowedDomains: [],
      createdAt: now,
      updatedAt: now,
    });
    this.save(data);
    return true;
  }

  list(): Array<{ account: string; record: CredentialRecord }> {
    return this.load().credentials.map((record) => ({
      account: accountForRecord(record),
      record,
    }));
  }

  private load(): MetadataFile {
    if (!existsSync(this.metadataPath)) {
      return { version: CURRENT_VERSION, credentials: [] };
    }
    try {
      const parsed = MetadataFileSchema.safeParse(
        JSON.parse(readFileSync(this.metadataPath, "utf-8")),
      );
      return parsed.success ? parsed.data : emptyFile();
    } catch {
      return emptyFile();
    }
  }

  private save(data: MetadataFile): void {
    const dir = dirname(this.metadataPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tmpPath = join(dir, `.tmp-${randomUUID()}`);
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    renameSync(tmpPath, this.metadataPath);
  }
}

let processStore: CesMetadataStore | undefined;

export function initMetadataStore(): CesMetadataStore {
  processStore = new CesMetadataStore();
  return processStore;
}

export function getMetadataStore(): CesMetadataStore {
  if (!processStore) {
    processStore = new CesMetadataStore();
  }
  return processStore;
}

/**
 * Read credential records from a legacy metadata file (CES import 003 reads
 * the leftover workspace `metadata.json`). The CES store itself always
 * persists at the canonical data-root path; this reader is import-only.
 */
export function readCredentialRecordsFromFile(
  path: string,
): CredentialRecord[] {
  if (!existsSync(path)) {
    return [];
  }
  try {
    const parsed = MetadataFileSchema.safeParse(
      JSON.parse(readFileSync(path, "utf-8")),
    );
    return parsed.success ? parsed.data.credentials : [];
  } catch {
    return [];
  }
}

/** Test-only: drop the process store so the next init uses a fresh path. */
export function resetMetadataStoreForTests(): void {
  processStore = undefined;
}
