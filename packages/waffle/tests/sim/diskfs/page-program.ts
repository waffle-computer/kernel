import { concatBytes } from "../../../vfs/bytes.js"
import { isVfsErrnoError } from "../../../vfs/errno.js"
import type { OpenFile, Publication, RootedFilesystem } from "../../../vfs/public/types.js"
import type { SyncResult } from "../../../vfs/types.js"
import { VfsWorkerHostClient } from "../../../vfs/worker/host-client.js"
import { mixed, pickWeighted, type Weighted } from "./oracle/weighted.js"
import {
  PageRequestKind,
  type AskPage,
  type OpenRequest,
  type PageAnswer,
  type PageRequest,
} from "./page-requests.js"

/** The top twice, since the others do not exist until a command makes them. */
const DIRECTORIES = ["", "", "p/", "p/q/"]
const NAMES = ["a", "b", "c", "d"]
/** One byte for the plainest choice, then around the inline limit, a block edge and a few blocks. */
const SIZES = [1, 0, 256, 257, 4096, 4097, 9000, 20_000]
/** Where a workspace is mounted that is not the root itself. */
const WORKSPACE = "/w"
const TMPFS_BYTES = 1024 * 1024
/** With the slowest message, still shorter than the pause after which the kernel saves by itself. */
const STEADY_GAP_MS = 8

let client: VfsWorkerHostClient
let ask: AskPage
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
    return { operation: `op-${operations}`, isDurable: this.below(2) === 0 }
  }
}

/** What a page can do, each with how often it does it. */
const CHANGES: readonly Weighted<(draw: Draw) => Promise<unknown>>[] = [
  [5, writeInPlace],
  [6, replaceFile],
  [3, replaceContent],
  [3, publishStage],
  [3, mkdir],
  [3, rename],
  [3, (draw) => unlink(draw.path())],
  [1, (draw) => rmdir(draw.one(["p/q", "p"]))],
  [1, link],
  [1, (draw) => symlink("target", draw.path())],
  [1, (draw) => chmod(draw.path(), 0o600 + draw.below(64))],
  [2, (draw) => readFile(draw.path())],
]

/** Every call goes through here, so that no request and no answer is missed. */
async function asking<T>(
  request: PageRequest,
  call: () => Promise<T>,
  answerOf: (result: T) => PageAnswer = () => ({}),
): Promise<T> {
  const asked = ask(request)
  let result: T
  try {
    result = await call()
  } catch (error) {
    if (isVfsErrnoError(error)) asked.refused(error.errno, error.message)
    throw error
  }
  asked.done(answerOf(result))
  return result
}

/** A call that no name on the volume can stand in the way of. */
function handling<T>(what: string, call: () => Promise<T>): Promise<T> {
  return asking({ kind: PageRequestKind.HANDLE, what }, call)
}

function publish(
  request: Extract<PageRequest, { readonly isDurable: boolean }>,
  call: (options: { operation: string; durability: "durable" | "visible" }) => Promise<Publication>,
): Promise<Publication> {
  const { operation, isDurable } = request
  const durability = isDurable ? "durable" : "visible"
  return asking(
    request,
    () => call({ operation, durability }),
    (result) => (result.durability === "durable" ? { receipt: result.receipt } : {}),
  )
}

function save(call: () => Promise<readonly SyncResult[]>): Promise<unknown> {
  return asking({ kind: PageRequestKind.SYNC }, call, (results) => {
    return { receipt: results.find((result) => result.kind === "durable") }
  })
}

function replaceFile(draw: Draw): Promise<unknown> {
  const publication = draw.publication()
  const request = { path: draw.path(), bytes: draw.bytes(), ...publication }
  return publish({ kind: PageRequestKind.REPLACE_FILE, ...request }, (options) =>
    root.replaceFile(request.path, request.bytes, options),
  )
}

function replaceContent(draw: Draw): Promise<unknown> {
  const publication = draw.publication()
  const request = { path: draw.path(), bytes: draw.bytes(), ...publication }
  return publish({ kind: PageRequestKind.REPLACE_CONTENT, ...request }, (options) =>
    root.replaceContent(request.path, request.bytes, options),
  )
}

/** Write part of a file through a handle, which may make each write wait for the disk. */
async function writeInPlace(draw: Draw): Promise<void> {
  const { request, file } = await openFile(draw.path(), draw.below(4) === 1)
  try {
    await writeTo({ request, file }, draw.bytes(), BigInt(draw.one(SIZES)))
    if (draw.below(4) === 1) {
      const size = BigInt(draw.one(SIZES))
      await asking({ kind: PageRequestKind.TRUNCATE, file: request, size }, () =>
        file.truncate(size),
      )
    }
    if (draw.below(4) === 1) await save(async () => [await file.sync()])
  } finally {
    await handling("close", () => file.close())
  }
}

interface OpenedFile {
  readonly request: OpenRequest
  readonly file: OpenFile
}

async function openFile(path: string, sync = false): Promise<OpenedFile> {
  const request: OpenRequest = { kind: PageRequestKind.OPEN, path }
  const file = await asking(request, () =>
    root.open(path, { access: "readwrite", create: true, sync }),
  )
  return { request, file }
}

function writeTo({ request, file }: OpenedFile, bytes: Uint8Array, offset = 0n): Promise<unknown> {
  return asking(
    { kind: PageRequestKind.WRITE, file: request, offset, bytes },
    () => file.write(bytes, { offset }),
    (value) => ({ value }),
  )
}

async function publishStage(draw: Draw): Promise<unknown> {
  const publication = draw.publication()
  const stage = await handling("new stage", () => root.stageFile())
  const chunks: Uint8Array[] = []
  for (let more = draw.below(3); more >= 0; more -= 1) {
    const chunk = draw.bytes()
    chunks.push(chunk.slice())
    await handling("append", () => stage.write(chunk))
  }
  if (draw.below(5) === 1) return handling("abort", () => stage.abort())
  await handling("finish", () => stage.finish())
  const request = { path: draw.path(), bytes: concatBytes(chunks), ...publication }
  return publish({ kind: PageRequestKind.REPLACE_FILE, ...request }, (options) =>
    root.replaceFile(request.path, stage, options),
  )
}

function mkdir(draw: Draw): Promise<void> {
  const path = draw.one(["p", "p/q"])
  const recursive = draw.below(2) === 0
  return asking({ kind: PageRequestKind.MKDIR, path, recursive }, () =>
    root.mkdir(path, { recursive }),
  )
}

function rename(draw: Draw): Promise<void> {
  const from = draw.path()
  const to = draw.path()
  const exchange = draw.below(4) === 1
  return asking({ kind: PageRequestKind.RENAME, from, to, exchange }, () =>
    root.rename(from, to, { exchange }),
  )
}

function unlink(path: string): Promise<boolean> {
  return asking(
    { kind: PageRequestKind.UNLINK, path },
    () => root.unlink(path),
    (value) => ({ value }),
  )
}

function rmdir(path: string): Promise<void> {
  return asking({ kind: PageRequestKind.RMDIR, path }, () => root.rmdir(path))
}

function link(draw: Draw): Promise<void> {
  const from = draw.path()
  const to = draw.path()
  return asking({ kind: PageRequestKind.LINK, from, to }, () => root.link(from, to))
}

function symlink(target: string, path: string): Promise<void> {
  return asking({ kind: PageRequestKind.SYMLINK, target, path }, () => root.symlink(target, path))
}

function chmod(path: string, mode: number): Promise<unknown> {
  return asking({ kind: PageRequestKind.CHMOD, path, mode }, () => root.chmod(path, mode))
}

function readFile(path: string): Promise<unknown> {
  return asking(
    { kind: PageRequestKind.READ_FILE, path },
    () => root.readFile(path),
    ({ bytes }) => ({ value: bytes }),
  )
}

/**
 * Start the kernel at the other end of `port`, as a page that opens its workspace: as the root of
 * its filesystem, or `isNested` in a directory of it, where it can be unmounted.
 */
export async function open(
  port: MessagePort,
  isNested: boolean,
  askPage: AskPage,
): Promise<boolean> {
  ask = askPage
  isDetachable = isNested
  const workspace = { type: "diskfs", backend: "memory", workspace: "simulated" } as const
  const nested = [
    { at: "/", type: "tmpfs" },
    { ...workspace, at: WORKSPACE },
  ] as const
  try {
    client = await asking({ kind: PageRequestKind.MOUNT }, () =>
      VfsWorkerHostClient.open(
        {
          mounts: isNested ? nested : [{ ...workspace, at: "/" }],
          tmpfsBytes: TMPFS_BYTES,
        },
        { worker: port as unknown as Worker },
      ),
    )
    root = await handling("root", () => client.root(isNested ? WORKSPACE : "/"))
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
    await save(() => client.sync())
    return true
  } catch (error) {
    return refused(error)
  }
}

/** Read every file there is. What a missing one answers is checked as well. */
export async function readAll(): Promise<void> {
  const paths = Array.from(new Set(DIRECTORIES)).flatMap((directory) =>
    NAMES.map((name) => directory + name),
  )
  await Promise.all(paths.map((path) => readFile(path).catch(refused)))
}

/** One small change that nobody syncs. */
export async function touch(): Promise<boolean> {
  try {
    const touched = await openFile("touched")
    await writeTo(touched, new Uint8Array(300))
    await handling("close", () => touched.file.close())
    return true
  } catch (error) {
    return refused(error)
  }
}

/** Keep changing one file for `ms`, never pausing long, and leave it to the kernel when to save. */
export async function changeSteadily(ms: number): Promise<boolean> {
  try {
    const { file } = await openFile("steady")
    await handling("close", () => file.close())
    const end = performance.now() + ms
    const changes: Promise<unknown>[] = []
    while (performance.now() < end) {
      changes.push(chmod("steady", 0o600 + (changes.length % 64)).catch(refused))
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
 * time, and sync meanwhile. Whoever hears that this sync worked relies on the last write.
 */
export async function detach(): Promise<boolean> {
  if (!isDetachable) return false
  try {
    const last = await openFile("last")
    const mount = client.mounts.list().find(({ type }) => type === "diskfs")!
    await handling("unmount", () => client.mounts.unmount(mount.id, { detach: true }))
    await writeTo(last, new Uint8Array(300))
    // Nothing else holds the volume. Closing it for the last time is what this sync waits for.
    for (const handle of [root, last.file]) {
      handling("close", () => handle.close()).catch(refused)
    }
    const request = { kind: PageRequestKind.SYNC, isUnmounted: true } as const
    await asking(request, () => client.sync())
    return true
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
