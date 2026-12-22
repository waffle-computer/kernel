import { runtimeKernelWorker } from "../../../browser/shared-fs-state.js"
import { SharedFilesystem } from "../../../browser/shared-fs.js"
import { declareSharedMemoryPlatform } from "../../../memory/platform.js"
import {
  bytes,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../../../memory/reservations.js"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.js"
import { createOpfsWorkspacesApi } from "../../../vfs/public/browser-workspaces.js"
import type { VfsIdentity } from "../../../vfs/runtime-bridge.js"
import { bytesOf, describe, type Content } from "./content.js"
import { outcomeOf, type Outcome } from "./outcome.js"

/** A page of an app that runs one filesystem, on storage that outlives the page. */

export interface FilesystemWorkers {
  readonly kernel: () => Worker
  readonly opfsIo: () => Worker
}

/** Room for far more lanes than a page here ever has. */
const BUDGET_BYTES = 256 * 1024 * 1024

let reservations: RuntimeReservations
let filesystem: SharedFilesystem
const lanes = new Map<number, VfsIdentity>()

/** Open the filesystem called `name`, once no other page has it. `lost` hears why it lost it. */
export function boot(
  name: string,
  { kernel, opfsIo }: FilesystemWorkers,
  lost: (reason: string) => void,
): Promise<Outcome<void>> {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(BUDGET_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  filesystem = new SharedFilesystem(
    {
      storage: "opfs",
      name,
      worker: runtimeKernelWorker(kernel),
      opfsIo,
      timezone: "UTC",
      workspaceOwnership: { onBusy: "wait", park: "hidden" },
    },
    undefined,
    reservations,
  )
  filesystem.onOwnershipLost = ({ reason, message }) => lost(`${reason}: ${message}`)
  return outcomeOf(() => filesystem.ready())
}

/** What the docs advise for a filesystem that is corrupt: start over with an empty one. */
export function erase(name: string, opfsIo: () => Worker): Promise<Outcome<void>> {
  return outcomeOf(() => createOpfsWorkspacesApi({ opfsSource: { opfsIo } }).eraseCorrupt(name))
}

/** Save `content` as `file`, and call `saved` once the filesystem promised to keep it. */
export function write(file: string, content: Content, saved: () => void): Promise<Outcome<void>> {
  return outcomeOf(async () => {
    const root = await filesystem.root("/")
    const operation = crypto.randomUUID()
    await root.replaceFile(file, bytesOf(content), { operation, durability: "durable" })
    saved()
    await root.close()
  })
}

export function deleteFile(file: string, saved: () => void): Promise<Outcome<void>> {
  return outcomeOf(async () => {
    await filesystem.remove(`/${file}`)
    await filesystem.sync()
    saved()
  })
}

/** What each of `files` holds now. A file that is not there is left out. */
export function read(files: readonly string[]): Promise<Outcome<Readonly<Record<string, string>>>> {
  return outcomeOf(async () => {
    const found: Record<string, string> = {}
    for (const file of files) {
      const content = await ifThere(filesystem.readFile(`/${file}`))
      if (content) found[file] = describe(content)
    }
    return found
  })
}

async function ifThere<T>(reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return undefined
    throw error
  }
}

/** Give the program in `guest` a lane, and answer what to call the lane. */
export function attach(guest: Worker): Promise<Outcome<number>> {
  return outcomeOf(async () => {
    const identity = filesystem.createPrivateIdentity()
    const connection = filesystem.connect(identity)
    lanes.set(identity.laneId, identity)
    guest.postMessage(connection, [connection.port])
    return identity.laneId
  })
}

/** The program let go of `lane`: have the kernel let go of it too. */
export function quiesce(lane: number): Promise<Outcome<void>> {
  return outcomeOf(() => filesystem.quiesce(lanes.get(lane)!))
}

/** The program's Worker died with `lane` in use. */
export function reap(lane: number): Promise<Outcome<void>> {
  return outcomeOf(() => filesystem.reapProcess(lanes.get(lane)!))
}

/** The Worker that had `lane` is gone, so its memory can go as well. */
export function releaseLane(lane: number): void {
  filesystem.releaseLanes(lanes.get(lane)!)
  lanes.delete(lane)
}

/** End the filesystem, and then give its memory back, as a runtime does. */
export function dispose(): Promise<Outcome<void>> {
  return outcomeOf(async () => {
    try {
      await filesystem.dispose()
    } finally {
      if (filesystem.stopped) reservations.dispose()
    }
  })
}

export interface Charges {
  /** All shared memory the page pays for. */
  readonly bytes: number
  /** The part that does not only wait for the engine to collect it. */
  readonly inUse: number
  /** What the bytes are for. */
  readonly labels: string
}

export function charges(): Charges {
  const { reservedBytes, awaitingReleaseBytes, holders } = reservations.snapshot()
  return {
    bytes: reservedBytes,
    inUse: reservedBytes - awaitingReleaseBytes,
    labels: holders.map(({ label, state }) => `${label} (${state})`).join(", "),
  }
}
