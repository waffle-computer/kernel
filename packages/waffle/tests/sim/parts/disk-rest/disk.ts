/**
 * The disk Worker while another tab has the file. When it looks, how it asks the core, how it sleeps and whom it tells are the kernel's
 * own. The volume itself is not there: nothing that programs change here is ever saved.
 */
import { STORE_OWNER, diskSleep } from "../../../../kernel/page/disk-sleep.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { DiskCore } from "../../../../kernel/core/disk/disk.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { NO_ERROR } from "../../../../store/disk/head-values.ts"
import { AT, storeWords } from "../../lock/tables.ts"
import { diskCoreInRust } from "../../rust/core.ts"
import { type Context, needed } from "../../threads.ts"
import { N, PAGE, type RestPlan } from "./plan.ts"

type Asks = SharedDisk["listen"]
/** What the disk Worker's loop needs of a volume that it has given up. */
class GivenUp {
  readonly space = { isMostOutdated: false }
  readonly isRefusing = false
  readonly isRefused = false
  readonly refusal = NO_ERROR
  constructor(readonly listen: Asks) {}
  save(): void {}
  answer(): void {}
  /** It is only for the bytes of mapped files in the next save, and nothing is saved here. */
  leftAnew(): void {}
}
/** What the page hears, see `DiskJob.onUnsaved`. */
export interface Told {
  readonly refusal?: number | undefined
}

const never = (): Promise<never> => new Promise(() => {})
/** It goes at once and never comes back. */
const file = {
  isLost: false,
  close(): void {},
}

export async function restAsDisk({ memories, wasm, note, post }: Context<RestPlan>): Promise<void> {
  const w = storeWords(memories[0]!)
  const kernel = new TableOwner(memories[0]!, AT, DISK_OWNER)
  const core = new DiskCore(diskCoreInRust(kernel, needed(wasm)))
  const listen: Asks = (...asked) => {
    note(N.ASKS)
    const isLate = core.listen(...asked)
    note(N.ANSWERED, Number(isLate))
    return isLate
  }
  await runDisk({
    w,
    at: AT,
    owner: STORE_OWNER,
    disk: new GivenUp(listen) as unknown as SharedDisk,
    file: file as unknown as OpenFile,
    sleep: diskSleep(w, kernel),
    // The other tab keeps it.
    takeLock: never,
    giveLockBack: async () => {},
    onUnsaved: (refusal) => post(PAGE, { refusal } satisfies Told),
  })
}
