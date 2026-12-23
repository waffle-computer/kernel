import { memoryDisks } from "../../../testing/memory-disks.js"
import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import { VfsEngine } from "../../../vfs/engine.js"
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID } from "../../../vfs/types.js"
import { VfsKernelWorkerHost } from "../../../vfs/worker/kernel-worker.js"
import type { KernelWorkerRequest } from "../../../vfs/worker/protocol.js"
import { checkLiveVolume } from "./oracle/checker.js"
import type { DiskHistory } from "./oracle/history.js"
import type { Violation } from "./oracle/properties.js"
import { PageLedger, type PageCheck } from "./page-ledger.js"
import type { AskPage } from "./page-requests.js"
import { recordDriver } from "./recorded-driver.js"
import { attachDisk, type DiskSetup } from "./simulated-disk.js"

export { checkDisk, crashDisk } from "./simulated-disk.js"

/** The host formats a new disk for the guest user. */
const OWNER = { uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID }

let history: DiskHistory
let ledger: PageLedger
let driver: DiskfsDriver | undefined
let sweep: DiskSetup["sweep"]

/** The shipped engine. It only takes note of the disk driver the host mounts. */
class ObservedEngine extends VfsEngine {
  override mount(...[options, ...rest]: Parameters<VfsEngine["mount"]>) {
    if (options.driver instanceof DiskfsDriver) {
      driver = options.driver
      recordDriver(driver, history, sweep)
    }
    return super.mount(options, ...rest)
  }
}

/** Serve the page at the other end of `port`, as the kernel Worker does. */
export async function serve(port: MessagePort, setup: DiskSetup, check: PageCheck): Promise<void> {
  const attached = await attachDisk(setup, OWNER)
  history = attached.history
  sweep = setup.sweep
  ledger = new PageLedger(history, check)
  const host = new VfsKernelWorkerHost((event) => port.postMessage(event), {
    ...memoryDisks(attached.disk),
    createEngine: (tmpfsBudget) => new ObservedEngine({ tmpfsBudget }),
  })
  port.onmessage = (event: MessageEvent<KernelWorkerRequest>) => {
    void host.handleRequest(event.data).then(({ response, transfer }) => {
      port.postMessage(response, transfer ?? [])
    })
  }
}

/** The page is about to ask for this. It says so here first, past the port and the host. */
export const ask: AskPage = (request) => ledger.ask(request)

/** Compare the running volume with everything it answered. */
export async function checkLive(): Promise<readonly Violation[]> {
  if (!driver) throw new Error("The host mounted no volume")
  return checkLiveVolume(driver, history)
}
