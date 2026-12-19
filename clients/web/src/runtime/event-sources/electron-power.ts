import { publish } from "@/lib/event-bus";
import { subscribeToPowerEvents } from "@/runtime/power-events";

export function publishElectronPowerSource(): () => void {
  return subscribeToPowerEvents(({ kind }) => {
    switch (kind) {
      case "suspend":
        publish("power.suspend", {});
        break;
      case "resume":
        publish("power.resume", {});
        break;
      case "lock":
        publish("power.lock", {});
        break;
      case "unlock":
        publish("power.unlock", {});
        break;
      case "active":
        publish("power.active", {});
        break;
    }
  });
}
