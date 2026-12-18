import { RuntimeWorkerSignal } from "../../../browser/worker.js"
import { exitReason } from "../../../core/control/guest-exit.js"
import { WasiExit } from "../../../core/index.js"
import { ProcessSignalExit } from "../../../proc/abi.js"

type ImportUnwind = { kind: "signal"; code: number } | { kind: "exit"; code: number }

/** How the runtime ended the guest in an import, from what that import threw. */
export function importUnwind(thrown: unknown): ImportUnwind | undefined {
  const error = exitReason(thrown)
  if (error instanceof RuntimeWorkerSignal || error instanceof ProcessSignalExit)
    return { kind: "signal", code: error.signal }
  if (error instanceof WasiExit) return { kind: "exit", code: error.code }
  return undefined
}
