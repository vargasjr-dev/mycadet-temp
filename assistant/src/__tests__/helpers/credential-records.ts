import { afterEach, beforeEach } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { credentialKey } from "../../security/credential-key.js";
import {
  _ensureCesRecordsLoaded,
  _resetCredentialMetadataCacheForTests,
  type CredentialMetadata,
  getCredentialMetadataById,
} from "../../tools/credentials/metadata-store.js";

export function useCredentialRecords() {
  const ces = startTestCesRecordServer();
  beforeEach(_resetCredentialMetadataCacheForTests);
  afterEach(async () => {
    ces.records.clear();
    await cesRecordBackend.close();
    _resetCredentialMetadataCacheForTests();
  });
  return async (...records: CredentialMetadata[]) => {
    for (const record of records) {
      ces.records.set(credentialKey(record.service, record.field), record);
    }
    _resetCredentialMetadataCacheForTests();
    await _ensureCesRecordsLoaded();
    for (const record of records) {
      if (!getCredentialMetadataById(record.credentialId)) {
        throw new Error("Missing seeded record " + record.credentialId);
      }
    }
  };
}
