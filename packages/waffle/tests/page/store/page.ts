/** An application's page that starts runtimes on a disk where something may be wrong. A case calls it through `storePage`. */
import { images } from "../../../kernel/page/api/images.ts"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import type { StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { startMachine } from "../../../kernel/page/own/machine.ts"
import type { Runtime } from "../../../runtime.ts"
import type { OwnerLossReason } from "../../../vfs/runtime-error.ts"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { openSign } from "../../../store/disk/site-sign.ts"
import { Errno } from "../../../vfs/errno.ts"
import type { Files } from "../../kernel/core.ts"
import { FileState, Head } from "../../../kernel/tables/store.ts"
import { type HeldSign, holdSign } from "./late-sign.ts"
import { type Deed, type Gate, type Order, PLACES, type Told, Trouble } from "./trouble.ts"

/** The runtime's files are at the root of this site. */
const FILES = "/"
const DISK_WORKER = new URL("/disk-worker.js", location.href).href
const NEVER_CLOSES: ReadonlySet<Trouble> = new Set([Trouble.PAUSE_CLOSE, Trouble.LATE_SIGN])
const PAUSES = new Set<Trouble>(PLACES)
  .add(Trouble.PAUSE_OPENED)
  .add(Trouble.PAUSE_OPENED_LATE)
  .add(Trouble.PAUSE_HELD)
  .add(Trouble.PAUSE_READ)
  .add(Trouble.PAUSE_SAVE)
  .add(Trouble.PAUSE_CLOSE)
  .add(Trouble.SIGN_FOUND)
  .add(Trouble.SIGN_AFTER_GO)
let trouble: Trouble | undefined
/** The names go into the tree on the disk soon after every commit, so that the next start has to read them there. */
let areTreesWritten = false
/** To the disk Worker that was started last, see `Gate`. */
let gate: Gate | undefined
let atGate = Promise.withResolvers<boolean | undefined>()
/** This page's own connection to the site's sign, once it listens for a clear. */
let sign: IDBDatabase | undefined
/** This page's first look at it, when that is late. */
let held: HeldSign | undefined
/** When the last disk Worker was made. */
let diskMadeAt = 0
const signEnded = Promise.withResolvers<void>()
const newCounter = (): Int32Array =>
  new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
/** The runtime names its disk Worker by its address. Here it gets one of this test, because the page has another beside it. */
class TestWorker extends Worker {
  /** Goes with what the runtime tells the disk Worker first. */
  private setup: Partial<DiskSetup> = {}
  constructor(address: string | URL, options?: WorkerOptions) {
    const isDisk = String(address) === DISK_WORKER
    const own = trouble ? "/store-denied-worker.js" : "/store-disk-worker.js"
    super(isDisk ? own : address, { ...options, name: isDisk ? trouble : undefined })
    if (isDisk) diskMadeAt = performance.now()
    if (isDisk && areTreesWritten) this.setup = { checkpointAt: 1 }
    if (!isDisk || !trouble) return
    const { port1, port2 } = new MessageChannel()
    const [room, reads] = [newCounter(), newCounter()]
    this.postMessage({ gate: port2, room, reads } satisfies Gate, [port2])
    gate = { gate: port1, room, reads }
    port1.onmessage = ({ data }: MessageEvent<boolean | undefined>) => atGate.resolve(data)
    // A start that hears of the clear tries again with another Worker, which stops nowhere.
    if (PAUSES.has(trouble)) trouble = undefined
  }
  override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
    const { setup } = this
    const isPlain = setup.checkpointAt === undefined
    super.postMessage(
      isPlain ? message : Object.assign({}, message, setup),
      options as Transferable[],
    )
  }
}
globalThis.Worker = TestWorker

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** Far longer than a read, or a flush before it, takes on a slow disk of a busy machine. */
const READS_MOST_MS = 20_000
const LOOK_EVERY_MS = 50
/** Far longer than a page needs to hear of a clear. */
const LOSS_MOST_MS = 15_000
/** Longer than a case may take. */
const NEVER_MS = 600_000
/** Together they take less than a case may. */
const COMMITS_MOST = 300
const COMMIT_EVERY_MS = 100
/** After so many, the tree on the disk has everything from before them. */
const COMMITS_FOR_TREE = 12
const files = new Worker("/store-file-worker.js", { type: "module" })
interface Answer {
  readonly value?: unknown
  readonly error?: string
}
async function order(deed: Deed, volume: string): Promise<unknown> {
  const { port1, port2 } = new MessageChannel()
  const answered = new Promise<Answer>((resolve) => (port1.onmessage = ({ data }) => resolve(data)))
  files.postMessage({ deed, volume } satisfies Order, [port2])
  const { value, error } = await answered
  port1.close()
  if (error) throw new Error(error)
  return value
}
const errnoName = (errno: number | undefined): string | undefined =>
  Object.entries(Errno).find(([, number]) => number === errno)?.[0]
/** Nothing when it went well. */
async function told(work: () => Promise<unknown>): Promise<Told | null> {
  try {
    await work()
    return null
  } catch (error) {
    const { name, errno, code = errnoName(errno), message } = error as Partial<Told>
    return { name: String(name), code, errno, message: String(message) }
  }
}
/** What a page finds in a file. */
export type Seen = { readonly text: string | null } | { readonly failed: Told }
let runtime: Runtime | undefined
/** Why its volume is gone, once the page has heard that. */
let lossReason: OwnerLossReason | undefined
/** The words of the runtime's store. */
let words: Files["w"] | undefined
/** What it notes of lost changes in `localStorage`. */
let lostChanges: Awaited<ReturnType<StartMachine>>["lostChanges"]
function usedBlocks(): number {
  const [all, free, unsaved] = [Head.DISK_BLOCKS, Head.DISK_FREE, Head.DIRTY_PAGE_COUNT].map(
    (count) => Atomics.load(words!, count),
  )
  return all! - free! + unsaved!
}
/** Some change, and time for what the disk Worker does when nobody waits. */
async function commit(i: number): Promise<void> {
  await runtime!.filesystem.writeFileDurable("/work/commit", String(i))
  await sleep(COMMIT_EVERY_MS)
}
const start: StartMachine = async (...given) => {
  const machine = await startMachine(...given)
  words = machine.files.w
  lostChanges = machine.lostChanges
  return machine
}
const ops = {
  /** Without a volume, its files are in memory. */
  start(
    volume?: string,
    wrong?: Trouble,
    hasTrees = false,
    shutdownTimeoutMs?: number,
  ): Promise<Told | null> {
    trouble = wrong
    areTreesWritten = hasTrees
    atGate = Promise.withResolvers()
    // Tabs share these volumes, and each waits until the one before it has ended.
    const saved = { storage: "opfs", onBusy: "wait" } as const
    // A runtime gives up a disk that doesn't answer once this is over, and says the same then as after a clear.
    if (wrong && NEVER_CLOSES.has(wrong)) shutdownTimeoutMs = NEVER_MS
    const patience = shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }
    const filesystem = volume === undefined ? {} : { ...saved, ...patience, name: volume }
    const started = createRuntime({ files: FILES, filesystem }, start)
    runtime = started
    lossReason = undefined
    started.filesystem.onOwnershipLost = ({ reason }) => (lossReason = reason)
    return told(() => started.filesystem.ready())
  },
  /** Until the disk Worker has stopped where `start` was told, or has saved the last words on a disk that was full. */
  reached: (): Promise<boolean | undefined> => atGate.promise,
  async go(): Promise<void> {
    Atomics.store(gate!.room, 0, 1)
    gate!.gate.postMessage(undefined)
  },
  /** The runtime that starts next gets no answer about the site's sign before `showSign`. */
  async holdSign(prepare = false): Promise<void> {
    if (prepare) (await openSign(indexedDB)).close()
    held = holdSign()
  },
  showSign: async (): Promise<void> => held!.show(),
  /** How long the page went on asking for the sign before it made its disk Worker. */
  waitedForSign: async (): Promise<number> => diskMadeAt - held!.askedAt!,
  /**
   * From now on `hearsClear` can tell. The runtime looks into `localStorage` a second after its start. During a clear Firefox lets the page
   * stand in that call until the clear is over, or for 50 seconds. The page would hear nothing, and a disk Worker that goes on only after
   * this page has heard of the clear would keep it from ending. So the runtime looks before the clear.
   */
  async listen(): Promise<void> {
    lostChanges?.look()
    sign = await openSign(indexedDB)
    sign.onclose = () => signEnded.resolve()
  },
  /** Once the browser has ended this page's connection to the site's sign, as it does in a clear. */
  hearsClear: (): Promise<void> => signEnded.promise,
  async stop(): Promise<Told | null> {
    if (trouble === Trouble.LATE_SIGN) gate!.gate.postMessage(undefined)
    return told(() => runtime!.dispose())
  },
  async write(path: string, text: string): Promise<void> {
    await runtime!.filesystem.writeFile(path, text)
  },
  /** Over once the browser has saved it. */
  async save(path: string, text: string): Promise<void> {
    await runtime!.filesystem.writeFileDurable(path, text)
  },
  /** The last thing that is written before the page is hidden, and gives its volume to others. */
  async writeAndHide(path: string, text: string): Promise<void> {
    await runtime!.filesystem.writeFile(path, text)
    letGo(words!)
  },
  /** Until its disk Worker is about to close the file, which Chromium may never finish after a clear. */
  async givesFileUp(): Promise<void> {
    while (fileState(words!) === FileState.OPEN) await sleep(LOOK_EVERY_MS)
  },
  /** The page is shown again, and its programs want the disk. */
  async show(): Promise<void> {
    takeBack(words!)
  },
  /** Until it is certain for the page that the site was cleared, and it has ended the disk Worker. */
  async endsForClear(): Promise<void> {
    while (fileState(words!) !== FileState.CLEARED) await sleep(LOOK_EVERY_MS)
  },
  /** Why the volume is gone, as the page hears it, or nothing if it hears nothing in all that time. */
  async hearsOfLoss(): Promise<OwnerLossReason | null> {
    const end = performance.now() + LOSS_MOST_MS
    while (!lossReason && performance.now() < end) await sleep(LOOK_EVERY_MS)
    return lossReason ?? null
  },
  isLost: async (): Promise<boolean> => runtime!.filesystem.ownershipLost,
  async install(name: string, path: string): Promise<void> {
    const bytes = await (await fetch(`/${name}.wasm`)).bytes()
    await runtime!.filesystem.writeFile(path, bytes)
    await runtime!.filesystem.chmod(path, 0o755)
  },
  /** What the program writes to its standard output. */
  async run(path: string, ...args: string[]): Promise<string> {
    const { exit, stdout } = await runtime!.run(path, args)
    return `${new TextDecoder().decode(stdout.bytes)}${exit?.code === 0 ? "" : JSON.stringify(exit)}`
  },
  async names(path: string): Promise<string[]> {
    const found = await runtime!.filesystem.lookup(path)
    return found?.kind === "dir" ? Array.from(found.children.keys()) : []
  },
  /** Old files: `count` in each of so many folders of `path`, all of them saved. */
  async fill(path: string, folders: number, count: number): Promise<void> {
    const { filesystem } = runtime!
    for (let i = 0; i < folders; i++) {
      await filesystem.mkdirp(`${path}/d${i}`)
      for (let j = 0; j < count; j++) await filesystem.writeFile(`${path}/d${i}/f${j}`, "old")
    }
    for (let i = 0; i < COMMITS_FOR_TREE; i++) await commit(i)
  },
  /** How often a slow disk was read until now, and after the next read. The same number twice when no other one comes. */
  async readsLater(): Promise<number[]> {
    const { reads } = gate!
    const before = Atomics.load(reads, 0)
    const end = performance.now() + READS_MOST_MS
    while (Atomics.load(reads, 0) === before && performance.now() < end) await sleep(LOOK_EVERY_MS)
    return [before, Atomics.load(reads, 0)]
  },
  /** Blocks of the disk that are in use once there are fewer than `most`. What was deleted is free after some more commits. */
  async usedBelow(most: number): Promise<number> {
    for (let i = 0; i < COMMITS_MOST && usedBlocks() >= most; i++) await commit(i)
    return usedBlocks()
  },
  async remove(path: string): Promise<void> {
    await runtime!.filesystem.remove(path)
  },
  /** Null when there is no such file. */
  async read(path: string): Promise<string | null> {
    return (await runtime!.filesystem.readText(path)) ?? null
  },
  /** The same, or why nobody can say that any more. */
  async look(path: string): Promise<Seen> {
    let text: string | null = null
    const failed = await told(async () => void (text = await ops.read(path)))
    return failed ? { failed } : { text }
  },
  /**
   * The page has no time for anything: for `ms`, and then until programs have read from the disk `more` times again. Says how
   * often they have. A slow disk only makes it longer, but a program that waits for the page reads nothing more.
   */
  async busy(ms: number, more: number): Promise<number> {
    const { reads } = gate!
    const end = performance.now() + ms
    while (performance.now() < end);
    const before = Atomics.load(reads, 0)
    const limit = end + READS_MOST_MS
    while (Atomics.load(reads, 0) < before + more && performance.now() < limit);
    return Atomics.load(reads, 0) - before
  },
  async eraseWithoutLocks(volume: string) {
    const denied = new DOMException("no locks", "SecurityError")
    const { request } = LockManager.prototype
    let escaped = false
    const notice = (event: PromiseRejectionEvent): void => {
      if (event.reason === denied) escaped = true
    }
    addEventListener("unhandledrejection", notice)
    LockManager.prototype.request = () => Promise.reject(denied)
    try {
      const error = await images.eraseCorrupt(volume, { files: FILES }).catch((why: unknown) => why)
      return { received: error === denied, escaped }
    } finally {
      LockManager.prototype.request = request
      removeEventListener("unhandledrejection", notice)
    }
  },
  erase(volume: string, wrong?: Trouble): Promise<Told | null> {
    trouble = wrong
    return told(() => images.eraseCorrupt(volume, { files: FILES }))
  },
  order,
  /** Somebody waits for the volume's lock. */
  async isWaiting(volume: string): Promise<boolean> {
    const { pending = [] } = await navigator.locks.query()
    return pending.some(({ name }) => name === `volume:${volume}`)
  },
  /** The Web Locks about volumes that somebody has or waits for. */
  async locks(): Promise<string[]> {
    const { held = [], pending = [] } = await navigator.locks.query()
    return held
      .concat(pending)
      .map(({ name }) => String(name))
      .filter((name) => name.startsWith("volume:"))
  },
}
export type StoreOps = typeof ops
Object.assign(globalThis, {
  storePage: (op: keyof StoreOps, ...args: unknown[]): Promise<unknown> =>
    (ops[op] as (...given: unknown[]) => Promise<unknown>)(...args),
})
