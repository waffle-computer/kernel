import { runtimeKernelWorker } from "../../../../browser/shared-fs-state.js"
import { SharedFilesystem } from "../../../../browser/shared-fs.js"
import { PageRuntimeOwner } from "../../../../core/control/page-owner.js"
import { declareSharedMemoryPlatform } from "../../../../memory/platform.js"
import {
  bytes,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../../../../memory/reservations.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import type { LeaderRuntime, PresenceStartup } from "../../../../vfs/ownership/presence.js"
import { RuntimeStartupStage } from "../../../../vfs/shared/startup-stage.js"
import { WORKSPACE } from "../light-protocol.js"
import { join as joinPresence, PLAIN_APP, type PageSetup } from "../page-program.js"

export { leave, seen } from "../page-program.js"

/** Room for far more than a page here ever has. */
const BUDGET_BYTES = 256 * 1024 * 1024
/** On the workspace's disk. */
const JOURNAL = "journal"
/** In the kernel's memory, so it lasts as long as the boot. */
const BOOT_NOTE = "/tmp/boot"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** The memory of the page, whichever of its runtimes uses it. */
let ledger: SharedMemoryLedger | undefined

function openReservations(): RuntimeReservations {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(BUDGET_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  ledger ??= new SharedMemoryLedger(platform)
  return ledger.openRuntime(platform)
}

/** The part of a runtime that has the workspace: its filesystem, and its claim on the page. */
class StorageRuntime implements LeaderRuntime {
  private readonly owner = new PageRuntimeOwner()
  private readonly reservations = openReservations()
  readonly filesystem: SharedFilesystem

  constructor({ storage, park, watch }: PageSetup, startup: PresenceStartup) {
    const { signal } = startup
    this.filesystem = new SharedFilesystem(
      {
        storage: "opfs",
        name: WORKSPACE,
        worker: runtimeKernelWorker(storage!.kernel),
        opfsIo: storage!.opfsIo,
        timezone: "UTC",
        workspaceOwnership: { onBusy: "wait", park, signal },
      },
      (stage, detail) => {
        if (stage === RuntimeStartupStage.LockAcquired) watch.owns()
        startup.onStartupStage(stage, detail)
      },
      this.reservations,
    )
  }

  async dispose(): Promise<void> {
    try {
      await this.filesystem.dispose()
    } finally {
      if (this.filesystem.stopped) {
        this.reservations.dispose()
        this.owner.release()
      }
    }
  }
}

let running: StorageRuntime | undefined
let boots = 0

async function start(setup: PageSetup, startup: PresenceStartup): Promise<LeaderRuntime> {
  setup.watch.starts(document.visibilityState === "visible")
  const runtime = new StorageRuntime(setup, startup)
  try {
    await runtime.filesystem.ready()
    boots += 1
    await runtime.filesystem.writeFile(BOOT_NOTE, encoder.encode(String(boots)))
  } catch (error) {
    await runtime.dispose()
    throw error
  }
  running = runtime
  setup.storage!.opened()
  return runtime
}

/** Take part in the workspace's presence, with a filesystem on the site's storage. */
export function join(setup: PageSetup): void {
  joinPresence(setup, { ...PLAIN_APP, start: (startup) => start(setup, startup) })
}

/** Save `entry` in the workspace, and call `saved` once the filesystem promised to keep it. */
export async function save(entry: number, saved: () => void): Promise<void> {
  const { filesystem } = running!
  const root = await filesystem.root("/")
  const operation = crypto.randomUUID()
  const content = encoder.encode(String(entry))
  await root.replaceFile(JOURNAL, content, { operation, durability: "durable" })
  saved()
  await root.close()
}

/** What the workspace holds: the last entry, and 0 if there is none. */
export async function load(): Promise<number> {
  try {
    return Number(decoder.decode(await running!.filesystem.readFile(`/${JOURNAL}`)))
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return 0
    throw error
  }
}

/** Whether the filesystem still has what this boot of it put into memory. */
export async function keptBoot(): Promise<boolean> {
  return decoder.decode(await running!.filesystem.readFile(BOOT_NOTE)) === String(boots)
}
