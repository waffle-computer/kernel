import { isVfsErrnoError } from "../../../vfs/errno.js"
import type { Publication, RootedFilesystem } from "../../../vfs/public/types.js"
import type { SyncResult } from "../../../vfs/types.js"
import { VfsWorkerHostClient } from "../../../vfs/worker/host-client.js"
import type { Acknowledgement } from "./oracle/history.js"
import { mixed, pickWeighted, type Weighted } from "./oracle/weighted.js"

/** The top twice, since the others do not exist until a command makes them. */
const DIRECTORIES = ["", "", "p/", "p/q/"]
const NAMES = ["a", "b", "c", "d"]
/** Around the inline limit, a block edge, and a few blocks. */
const SIZES = [0, 1, 256, 257, 4096, 4097, 9000, 20_000]
/** Where a workspace is mounted that is not the root itself. */
const WORKSPACE = "/w"
const TMPFS_BYTES = 1024 * 1024
/** With the slowest message, still shorter than the pause after which the kernel saves by itself. */
const STEADY_GAP_MS = 8

/** Hears of every receipt the page gets, at the moment the page has it. */
type Told = (receipt: Acknowledgement) => void

let client: VfsWorkerHostClient
let told: Told
let root: RootedFilesystem
let operations = 0
/** The root of the filesystem stays mounted for as long as anything is mounted below it. */
let isDetachable = false

/** Draws from one command's numbers. Past their end every draw is 0. */
class Draw {
  private at = 0

  constructor(private readonly numbers: readonly number[]) {}

  below(bound: number): number {
    const number = this.numbers[this.at] ?? 0
    this.at += 1
    return number % bound
  }

  one<T>(values: readonly T[]): T {
    return values[this.below(values.length)]!
  }

  path(): string {
    return this.one(DIRECTORIES) + this.one(NAMES)
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.one(SIZES)).fill(1 + this.below(250))
  }

  /** Drawn before anything else, so that a command with few numbers can be durable too. */
  publication() {
    operations += 1
    const durability = this.one(["durable", "visible"] as const)
    return { operation: `op-${operations}`, durability }
  }
}

/** What a page can ask, each with how often it is asked. */
const CHANGES: readonly Weighted<(draw: Draw) => Promise<unknown>>[] = [
  [5, writeInPlace],
  [6, replaceFile],
  [3, replaceContent],
  [3, publishStage],
  [3, (draw) => root.mkdir(draw.one(["p", "p/q"]), { recursive: draw.below(2) === 0 })],
  [3, (draw) => root.rename(draw.path(), draw.path(), { exchange: draw.below(4) === 1 })],
  [3, (draw) => root.unlink(draw.path())],
  [1, (draw) => root.rmdir(draw.one(["p/q", "p"]))],
  [1, (draw) => root.link(draw.path(), draw.path())],
  [1, (draw) => root.symlink("target", draw.path())],
  [1, (draw) => root.chmod(draw.path(), 0o600 + draw.below(64))],
  [2, (draw) => root.readFile(draw.path())],
]

async function published(publication: Promise<Publication>): Promise<void> {
  const result = await publication
  if (result.durability === "durable") told(result.receipt)
}

function saved(results: readonly SyncResult[]): void {
  for (const result of results) if (result.kind === "durable") told(result)
}

async function replaceFile(draw: Draw): Promise<void> {
  const publication = draw.publication()
  await published(root.replaceFile(draw.path(), draw.bytes(), publication))
}

async function replaceContent(draw: Draw): Promise<void> {
  const publication = draw.publication()
  await published(root.replaceContent(draw.path(), draw.bytes(), publication))
}

/** Write part of a file through a handle, which may make each write wait for the disk. */
async function writeInPlace(draw: Draw): Promise<void> {
  const path = draw.path()
  const isSynchronous = draw.below(4) === 1
  const file = await root.open(path, { access: "readwrite", create: true, sync: isSynchronous })
  try {
    await file.write(draw.bytes(), { offset: BigInt(draw.one(SIZES)) })
    if (draw.below(4) === 1) await file.truncate(BigInt(draw.one(SIZES)))
    if (draw.below(4) === 1) saved([await file.sync()])
  } finally {
    await file.close()
  }
}

async function publishStage(draw: Draw): Promise<void> {
  const publication = draw.publication()
  const stage = await root.stageFile()
  for (let chunks = draw.below(3); chunks >= 0; chunks -= 1) await stage.write(draw.bytes())
  if (draw.below(5) === 1) return stage.abort()
  await stage.finish()
  await published(root.replaceFile(draw.path(), stage, publication))
}

/**
 * Start the kernel at the other end of `port`, as a page that opens its workspace: as the root of
 * its filesystem, or `isNested` in a directory of it, where it can be unmounted.
 */
export async function open(
  port: MessagePort,
  isNested: boolean,
  onReceipt: Told,
): Promise<boolean> {
  told = onReceipt
  isDetachable = isNested
  const workspace = { type: "diskfs", backend: "memory", workspace: "simulated" } as const
  try {
    client = await VfsWorkerHostClient.open(
      {
        mounts: isNested
          ? [
              { at: "/", type: "tmpfs" },
              { ...workspace, at: WORKSPACE },
            ]
          : [{ ...workspace, at: "/" }],
        tmpfsBytes: TMPFS_BYTES,
      },
      { worker: port as unknown as Worker },
    )
    root = await client.root(isNested ? WORKSPACE : "/")
    return true
  } catch (error) {
    return refused(error)
  }
}

/**
 * One command, chosen by `numbers`, with each kind as often as `mix` says. False when the kernel
 * refused it.
 */
export async function change(numbers: readonly number[], mix: readonly number[]): Promise<boolean> {
  const draw = new Draw(numbers)
  const run = pickWeighted(mixed(CHANGES, mix), (below) => draw.below(below))
  try {
    await run(draw)
    return true
  } catch (error) {
    return refused(error)
  }
}

/** Save everything. False when the disk could not. */
export async function sync(): Promise<boolean> {
  try {
    saved(await client.sync())
    return true
  } catch (error) {
    return refused(error)
  }
}

/** One small change that nobody syncs. */
export async function touch(): Promise<boolean> {
  try {
    const file = await root.open("touched", { access: "readwrite", create: true })
    await file.write(new Uint8Array(300))
    await file.close()
    return true
  } catch (error) {
    return refused(error)
  }
}

/** Keep changing one file for `ms`, never pausing long, and leave it to the kernel when to save. */
export async function changeSteadily(ms: number): Promise<boolean> {
  try {
    const file = await root.open("steady", { access: "readwrite", create: true })
    await file.close()
    const end = performance.now() + ms
    const changes: Promise<unknown>[] = []
    while (performance.now() < end) {
      changes.push(root.chmod("steady", 0o600 + (changes.length % 64)).catch(refused))
      await new Promise((resolve) => setTimeout(resolve, STEADY_GAP_MS))
    }
    await Promise.all(changes)
    return true
  } catch (error) {
    return refused(error)
  }
}

/**
 * Unmount the workspace while a file of it is open, so that closing the file saves it for the last
 * time, and sync meanwhile. True when that sync said that everything is safe.
 */
export async function detach(): Promise<boolean> {
  try {
    const file = await root.open("last", { access: "readwrite", create: true })
    const mount = client.mounts.list().find(({ type }) => type === "diskfs")
    if (!mount || !isDetachable) return false
    await client.mounts.unmount(mount.id, { detach: true })
    await file.write(new Uint8Array(300))
    // Nothing else holds the volume. Closing it for the last time is what this sync waits for.
    for (const handle of [root, file]) handle.close().catch(refused)
    return await sync()
  } catch (error) {
    return refused(error)
  }
}

export function dispose(): Promise<void> {
  return client.dispose()
}

/** A refusal is an answer. Anything else is a defect, and fails the run. */
function refused(error: unknown): false {
  if (isVfsErrnoError(error)) return false
  throw error
}
