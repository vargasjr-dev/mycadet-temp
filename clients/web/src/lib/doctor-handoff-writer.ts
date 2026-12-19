import { requestHostNavigation } from "./host-navigate";

const HANDOFF_KEY = "mycadet-doctor-handoff";

export const DOCTOR_PAGE_PATH = "/account/doctor";

/** Park the prompt and ask the host shell to open the Doctor page. */
export function requestDoctorPage(prompt?: string): void {
  if (prompt) {
    try {
      sessionStorage.setItem(
        HANDOFF_KEY,
        JSON.stringify({ prompt, parkedAt: Date.now() }),
      );
    } catch {
      // Storage denied: the Doctor page just opens empty.
    }
  }
  requestHostNavigation(DOCTOR_PAGE_PATH);
}
