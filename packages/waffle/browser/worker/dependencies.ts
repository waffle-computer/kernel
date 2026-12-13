import { WasmImportModule, WasmWaitImport } from "../../memory/wasm-format.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import type { RuntimeWorkerRequest } from "./contracts.js"
import type { SupervisedWaitImage } from "./supervised-waits.js"
/**
 * The modules a runtime process needs, all requested at once: awaiting them one by one costs a
 * fetch round trip each. All resolve before the synchronous binding step. A restore can then
 * bind the live image inside fork_resume without yielding or re-entering the command.
 */
export function loadProcessModulesFor(
  shared: boolean,
  loadClient = () => import("../../proc/worker-client.js"),
) {
  const client = loadClient()
  const host = Promise.all([
    shared ? import("../../proc/tty/relayed.js") : undefined,
    import("../../proc/filesystem-codec.js"),
    import("../../proc/worker-pipes.js"),
    import("../../proc/abi.js"),
    import("../runtime-terminals.js"),
  ])
  client.catch(() => {})
  host.catch(() => {})
  return { client, host }
}

export function loadProcessModules(
  req: RuntimeWorkerRequest,
  loadClient = () => import("../../proc/worker-client.js"),
) {
  if (!req.runtimeProcess) return null
  return loadProcessModulesFor(req.sharedMemory !== undefined, loadClient)
}

/**
 * The supervised-wait front-end, loaded only for a module the interrupt rewriter gave
 * `__waffle_wait32/64`, and bound to the image's park lane.
 */
export function loadSupervisedWaits(req: RuntimeWorkerRequest) {
  const imported = WebAssembly.Module.imports(req.module).some(
    (entry) =>
      entry.module === WasmImportModule.RuntimeProc && entry.name === WasmWaitImport.Wait32,
  )
  if (!imported) return undefined
  const parkLane = req.parkLane
  if (!parkLane) throw new ExecutableFormatError("supervised waits require the image's park lane")
  const loading = import("./supervised-waits.js").then(
    ({ createFrontEndWaitImports }) =>
      (image: Omit<SupervisedWaitImage, "parkLane">) =>
        createFrontEndWaitImports({ ...image, parkLane }),
  )
  loading.catch(() => {})
  return loading
}

/** `runtime_proc` functions: i32 and i64 parameters, and an i32 result or none. */
type ProcessImportTarget = Record<string, (...args: never[]) => number | void>

/** Add the loaded supervised waits to the image's `runtime_proc` imports, before linking. */
export function installSupervisedWaits(
  loading: Awaited<ReturnType<typeof loadSupervisedWaits>>,
  processImports: ProcessImportTarget,
  image: Omit<SupervisedWaitImage, "parkLane">,
): void {
  if (!loading) return
  const waits = loading(image)
  processImports[WasmWaitImport.Wait32] = waits[WasmWaitImport.Wait32]
  processImports[WasmWaitImport.Wait64] = waits[WasmWaitImport.Wait64]
}
