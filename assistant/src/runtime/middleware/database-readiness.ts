import { isDbMigrationGateBypassed } from "../../daemon/daemon-readiness.js";
import { dbMigrationUnavailableResponse } from "../routes/identity-routes.js";
import type { HttpMiddleware } from "./compose.js";

export const withDatabaseReadiness: HttpMiddleware =
  (next) => async (context) => {
    if (!isDbMigrationGateBypassed(context.match?.route.migrationAccess)) {
      const unavailable = dbMigrationUnavailableResponse();
      if (unavailable) {
        return unavailable;
      }
    }
    return next(context);
  };
