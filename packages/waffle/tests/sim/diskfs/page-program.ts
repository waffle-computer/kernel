import { concatBytes } from "../../../vfs/bytes.js"
import { isVfsErrnoError } from "../../../vfs/errno.js"
import type { Publication, RootedFilesystem } from "../../../vfs/public/types.js"
import type { SyncResult } from "../../../vfs/types.js"
import { VfsWorkerHostClient } from "../../../vfs/worker/host-client.js"
import {
  PageRequestKind,
  type AskPage,
  type OpenRequest,
  type PageAnswer,
  type PageRequest,
} from "./page-requests.js"
import { AnswerSweep, type SweepSetup } from "./sweep/answer-sweep.js"

/** The top twice, since the others do not exist until a command makes them. */
const DIRECTORIES = ["", "", "p/", "p/q/"]
const NAMES = ["a", "b", "c", "d"]
/** One byte for the plainest choice, then around the inline limit, a block edge and a few blocks. */
const SIZES = [1, 0, 256, 257, 4096, 4097, 9000, 20_000]
const TMPFS_BYTES = 1024 * 1024

let client: VfsWorkerHostClient
let ask: AskPage
let root: RootedFilesystem
let operations = 0
let sweep: AnswerSweep | undefined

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
const CHANGES: readonly (readonly [number, (draw: Draw) => Promise<unknown>])[] = [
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
const TOTAL_WEIGHT = CHANGES.reduce((total, [weight]) => total + weight, 0)

/** Requests that are answered with something to make more requests with. */
const HANDLES: ReadonlySet<PageRequestKind> = new Set([
  PageRequestKind.MOUNT,
  PageRequestKind.OPEN,
  PageRequestKind.HANDLE,
])

/** Requests that promise different things have different names. */
function nameOf(request: PageRequest): string {
  if (request.kind === PageRequestKind.HANDLE) return request.what
  const isVisible = "isDurable" in request && !request.isDurable
  return isVisible ? `${request.kind} visibly` : request.kind
}

/** Every call goes through here, so that no request and no answer is missed. */
async function asking<T>(
  request: PageRequest,
  call: () => Promise<T>,
  answerOf: (result: T) => PageAnswer = () => ({}),
): Promise<T> {
  const asked = ask(request)
  const swept = {
    name: nameOf(request),
    // Only bytes are the page's own to change. The rest is text and numbers.
    inputs: "bytes" in request ? [request.bytes] : [],
    isHandle: HANDLES.has(request.kind),
    isRead: request.kind === PageRequestKind.READ_FILE,
    call,
  }
  let result: T
  try {
    result = await (sweep ? sweep.call(swept) : call())
  } catch (error) {
    if (isVfsErrnoError(error)) asked.refused(error.errno, error.message)
    throw error
  }
  asked.done(answerOf(result))
  return result
}

/** A call that no name on the volume can stand in the way of. */
function handling<T>(what: string, call: () => Promise<T>, bytes?: Uint8Array): Promise<T> {
  return asking({ kind: PageRequestKind.HANDLE, what, bytes }, call)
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
    ({ mutation, version, durability: promised, ...rest }) => ({
      mutation,
      version,
      durability: promised,
      receipt: "receipt" in rest ? rest.receipt : undefined,
    }),
  )
}

function save(call: () => Promise<readonly SyncResult[]>): Promise<unknown> {
  return asking({ kind: PageRequestKind.SYNC }, call, (results) => {
    const [receipt, ...others] = results.filter((result) => result.kind === "durable")
    // The page has one volume that lasts, so one receipt has to stand for all of it.
    return { receipt: others.length === 0 ? receipt : undefined }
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

/** Write part of a file through a handle, and sometimes wait for that file alone. */
async function writeInPlace(draw: Draw): Promise<void> {
  const request: OpenRequest = { kind: PageRequestKind.OPEN, path: draw.path() }
  const file = await asking(request, () =>
    root.open(request.path, { access: "readwrite", create: true }),
  )
  try {
    const bytes = draw.bytes()
    const offset = BigInt(draw.one(SIZES))
    await asking(
      { kind: PageRequestKind.WRITE, file: request, offset, bytes },
      () => file.write(bytes, { offset }),
      (value) => ({ value }),
    )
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

async function publishStage(draw: Draw): Promise<unknown> {
  const publication = draw.publication()
  const stage = await handling("new stage", () => root.stageFile())
  const chunks: Uint8Array[] = []
  for (let more = draw.below(3); more >= 0; more -= 1) {
    const chunk = draw.bytes()
    chunks.push(chunk.slice())
    await handling("append", () => stage.write(chunk), chunk)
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
  return asking(
    { kind: PageRequestKind.CHMOD, path, mode },
    () => root.chmod(path, mode),
    (version) => ({ version }),
  )
}

function readFile(path: string): Promise<unknown> {
  return asking(
    { kind: PageRequestKind.READ_FILE, path },
    () => root.readFile(path),
    ({ bytes, version }) => ({ value: bytes, version }),
  )
}

/** Start the kernel at the other end of `port`, as a page that opens its workspace. */
export async function open(
  port: MessagePort,
  askPage: AskPage,
  sweepSetup?: SweepSetup,
): Promise<boolean> {
  ask = askPage
  sweep = sweepSetup && new AnswerSweep(sweepSetup)
  try {
    client = await asking({ kind: PageRequestKind.MOUNT }, () =>
      VfsWorkerHostClient.open(
        {
          mounts: [{ at: "/", type: "diskfs", backend: "memory", workspace: "simulated" }],
          tmpfsBytes: TMPFS_BYTES,
        },
        { worker: port as unknown as Worker },
      ),
    )
    root = await handling("root", () => client.root("/"))
    return true
  } catch (error) {
    return refused(error)
  }
}

/** One command, chosen by `numbers`. False when the kernel refused it. */
export async function change(numbers: readonly number[]): Promise<boolean> {
  const draw = new Draw(numbers)
  let rest = draw.below(TOTAL_WEIGHT)
  const chosen = CHANGES.find(([weight]) => {
    rest -= weight
    return rest < 0
  })
  try {
    await chosen![1](draw)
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

export function dispose(): Promise<void> {
  return client.dispose()
}

/** A refusal is an answer. Anything else is a defect, and fails the run. */
function refused(error: unknown): false {
  if (isVfsErrnoError(error)) return false
  throw error
}
