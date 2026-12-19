import { useEffect, useLayoutEffect, useRef } from "react";

import { isElectron } from "@/runtime/is-electron";
import type { CadetCommand } from "@mycadet/ipc-contract";

export type CommandHandlers = Partial<
  Record<CadetCommand["kind"], (command: CadetCommand) => void>
>;

export function useCadetCommands(handlers: CommandHandlers): void {
  const handlersRef = useRef<CommandHandlers>(handlers);
  useLayoutEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (!isElectron()) {
      return;
    }
    const bridge = window.cadet;
    if (!bridge) {
      return;
    }
    return bridge.commands.on((command) => {
      handlersRef.current[command.kind]?.(command);
    });
  }, []);
}
