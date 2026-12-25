/** A runtime on real tables, whose Worker is played by this thread. Its programs are functions. */
import { unpackStart } from "../../../../kernel/worker/start-request.ts"
import type { ExecRequest, StringBlock } from "../../../../kernel/abi/calls.ts"
import { HEAD_BYTES, interpreterOf } from "../../../../kernel/abi/exec-request.ts"
import { addedTo } from "../../../../kernel/core-install.ts"
import { CannotBring, Pending } from "../../../../kernel/late/pending.ts"
import type { PageAdapter } from "../../../../kernel/lane/adapters.ts"
import { SystemImage } from "../../../../kernel/late/system-image.ts"
import type { PageView } from "../../../../kernel/page/api/life/parking.ts"
import type { Machine } from "../../../../kernel/page/api/page.ts"
import { PageFiles } from "../../../../kernel/page/page-files.ts"
import { packedProblem } from "../../../../kernel/worker/packed.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"
import {
  Errno,
  exited,
  F,
  Files,
  FilesInRust,
  FileType,
  hasBegun,
  Kernel,
  type KernelLayout,
  kernelLayout,
  newStat,
  NONE,
  notStarted,
  OpenFlag,
  P,
  PAGE_OWNER,
  QuestionsInRust,
  ROOT_INO,
  SharedStore,
  signaled,
  USER,
  WOULD_BLOCK,
} from "../../core.ts"
import { OwnerLossReason } from "../../../../vfs/runtime-error.ts"
import { memoryFor, pageCore } from "./memory.ts"
import { startLater } from "./start-later.ts"

const WORKER = 1
const SIZES = { pages: 512, processes: 64 }
const PIPE_BYTES = 65536
const WASM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const RUNNABLE = 0o755
const MOST_SCRIPTS = 5
const NEVER = new AbortController().signal
const decoder = new TextDecoder()
const encoder = new TextEncoder()

export interface FakeProgram {
  readonly argv: readonly string[]
  readonly env: readonly string[]
  readonly slot: number
  /** Nothing at the end of the input, or when descriptor `fd` is closed. */
  read(fd: number): Promise<Uint8Array | undefined>
  /** False when nobody reads. */
  write(fd: number, data: string | Uint8Array): Promise<boolean>
  isClosed(fd: number): boolean
  /** Ends the program when somebody has killed it. */
  mustGoOn(): void
  /** Never settles. Only a signal ends the program. */
  sleep(): Promise<never>
  /** Does the same, but tries to have a child once it was killed, which would sleep too. A real program can be in the middle of a fork then. */
  sleepAndFork(): Promise<never>
}
/** Answers its exit code. */
export type Behaviour = (program: FakeProgram) => Promise<number>
class Killed extends Error {}

class FakeWorker {
  private isOver = false
  readonly started: string[] = []
  /** Puts the contents into a file that waits for them. A real Worker asks the page for that. */
  bring: Machine["bring"] = () => Promise.resolve(-Errno.IO)
  private constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
    private readonly programs: Readonly<Record<string, Behaviour>>,
  ) {}

  static start(
    kernel: Kernel,
    files: Files,
    programs: Readonly<Record<string, Behaviour>>,
  ): FakeWorker {
    const worker = new FakeWorker(kernel, files, programs)
    kernel.begin()
    void worker.work()
    return worker
  }
  stop(): void {
    this.isOver = true
  }
  private async work(): Promise<void> {
    while (!this.isOver) {
      for (let slot = this.kernel.nextJob(); slot !== NONE; slot = this.kernel.nextJob())
        void this.live(slot)
      await Bun.sleep(1)
    }
  }
  private async live(slot: number): Promise<void> {
    const { kernel } = this
    const { block, bytes } = kernel.takeJob(slot)
    const { cwd, request } = unpackStart(kernel.data(block, bytes).slice())
    kernel.finishJob(slot)
    await this.play(slot, async () => {
      const found = await this.find(slot, cwd, request)
      if (typeof found === "number") return notStarted(-found)
      hasBegun(kernel, slot)
      const program = this.programOf(slot, found, linesOf(request.environ))
      const path = found[0]!
      kernel.runs(slot, { path, args: encoder.encode(`${found.join("\0")}\0`), name: path })
      this.started.push(path)
      return exited(await this.programs[path]!(program))
    })
  }
  private headOf(path: string): Uint8Array {
    const { files } = this
    const head = new Uint8Array(HEAD_BYTES)
    // Whoever may run a file need not be allowed to read it.
    files.actFor(0, 0)
    const handle = files.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.QUIET, 0)
    const length = files.read(handle, head, 0)
    files.close(handle)
    return head.subarray(0, length)
  }
  /** The arguments of what runs in the end, or why nothing can. */
  private async find(
    slot: number,
    cwd: string,
    { executable, argv }: ExecRequest,
  ): Promise<readonly string[] | number> {
    const { files } = this
    files.actFor(USER, USER)
    const stat = newStat()
    const folder = files.stat(ROOT_INO, cwd, true, stat)
    if (folder < 0) return folder
    if (stat.type !== FileType.DIR) return -Errno.NOTDIR
    let found = linesOf(argv)
    for (let path = executable, scripts = 0; scripts < MOST_SCRIPTS; scripts++) {
      files.actFor(USER, USER)
      const errno = files.stat(ROOT_INO, path, true, stat)
      if (errno < 0) return errno
      if (!files.mayRun(stat)) return -Errno.ACCES
      const missing = await this.whole(slot, path)
      if (missing < 0) return missing
      const head = this.headOf(path)
      if (WASM.every((byte, at) => head[at] === byte)) return found
      const names = interpreterOf(head)
      if (!names) return -Errno.NOEXEC
      found = names.concat(path, found.slice(1))
      path = names[0]!
    }
    return -Errno.LOOP
  }
  /** Brings what is still to come of the file. 0, or why it does not come. */
  private async whole(slot: number, path: string): Promise<number> {
    const { files } = this
    const stat = newStat()
    for (;;) {
      this.checkKilled(slot)
      files.actFor(USER, USER)
      const errno = files.stat(ROOT_INO, path, true, stat)
      if (errno < 0 || stat.type !== FileType.FILE || stat.aux === 0) return errno
      let failed: number | undefined
      void this.bring(stat.row, stat.source.slice(), NEVER)
        .catch((error: unknown) => (error instanceof CannotBring ? -error.errno : -Errno.IO))
        .then((result) => (failed = result))
      while (failed === undefined) {
        await Bun.sleep(1)
        this.checkKilled(slot)
      }
      if (failed < 0) return failed
    }
  }
  /** `behaviour` answers the status word. */
  private async play(slot: number, behaviour: () => Promise<number>): Promise<void> {
    const { kernel } = this
    try {
      kernel.end(slot, await behaviour())
    } catch (error) {
      if (!(error instanceof Killed)) throw error
      if (!this.isOver) kernel.end(slot, signaled(kernel.proc(slot, P.Kill)))
    }
  }
  private programOf(slot: number, argv: readonly string[], env: readonly string[]): FakeProgram {
    const { kernel } = this
    const pipeOf = (fd: number): number => {
      const file = kernel.file(slot, fd)
      return file < 0 ? NONE : kernel.fileWord(file, F.Target)
    }
    const until = async (work: () => number): Promise<number> => {
      for (;;) {
        this.checkKilled(slot)
        const result = work()
        if (result !== WOULD_BLOCK) return result
        await Bun.sleep(1)
      }
    }
    return {
      argv,
      env,
      slot,
      isClosed: (fd) => pipeOf(fd) === NONE,
      mustGoOn: () => this.checkKilled(slot),
      read: async (fd) => {
        const pipe = pipeOf(fd)
        if (pipe === NONE) return undefined
        const bytes = new Uint8Array(PIPE_BYTES)
        const count = await until(() => kernel.readPipe(slot, pipe, false, bytes))
        return count > 0 ? bytes.subarray(0, count) : undefined
      },
      write: async (fd, given) => {
        const data = typeof given === "string" ? encoder.encode(given) : given
        for (let at = 0; at < data.length;) {
          const count = await until(() =>
            kernel.writePipe(slot, pipeOf(fd), false, data.subarray(at)),
          )
          if (count < 0) return false
          at += count
        }
        return true
      },
      sleep: () => this.sleep(slot),
      sleepAndFork: async () => {
        try {
          return await this.sleep(slot)
        } finally {
          const child = kernel.fork(slot)
          if (child >= 0) void this.play(child, () => this.sleep(child))
        }
      },
    }
  }
  private async sleep(slot: number): Promise<never> {
    for (;;) {
      this.checkKilled(slot)
      await Bun.sleep(1)
    }
  }
  /** These programs handle no signals, so each one ends them. */
  private checkKilled(slot: number): void {
    if (this.isOver || this.kernel.isEnding(slot)) throw new Killed()
  }
}
function linesOf({ bytes, count }: StringBlock): string[] {
  return decoder.decode(bytes).split("\0").slice(0, count)
}

export interface Made {
  readonly runtime: Runtime
  readonly files: PageFiles
  /** The tables as the programs see them. */
  readonly worker: Kernel
  /** What the Workers would know about programs. */
  readonly image: SystemImage
  /** Paths of the programs that the page wanted compiled before anybody started them. */
  readonly compiled: readonly string[]
  /** How large the buffers were in which contents went to the Workers. */
  readonly sent: readonly number[]
  /** Whom programs ask for files that come later. */
  readonly pending: Pending
  /** Where the page says that files of copies for `fork` are, by the number of the program. */
  readonly placed: readonly (readonly [number, readonly string[]])[]
  /** Paths of the programs that have begun. */
  readonly started: readonly string[]
  readonly lanes: FakeLanes
  /** For a test that keeps the lock for good. A real Worker would sleep then, and this one is on the thread of the test. */
  stopWorker(): void
  /** As when the storage of the workspace is gone. */
  loseWorkspace(): void
}
/** Where the page says which files have an adapter. No program starts with one here. */
export class FakeLanes {
  /** The adapters, by number from 1. */
  readonly adapters: PageAdapter[] = []
  /** Why the Worker that answers can't start. */
  failure: Error | undefined
  /** So often the page has asked for that Worker. */
  asked = 0
  constructor(private readonly image: SystemImage) {}
  readonly open: Machine["openLanes"] = async () => {
    this.asked++
    if (this.failure) throw this.failure
    return { adapt: (file, adapter) => this.image.adapted.add(file, this.numberOf(adapter)) }
  }
  private numberOf(adapter: PageAdapter): number {
    if (!this.adapters.includes(adapter)) this.adapters.push(adapter)
    return this.adapters.indexOf(adapter) + 1
  }
}
/** Somebody looks at this page all the time. */
const SEEN: PageView = {
  isHidden: () => false,
  isStoppedWhenHidden: () => false,
  listen: () => () => {},
}
/** `beside` is there before the page makes its first call. The page itself installs the programs in `later`. */
export function makeRuntime(
  programs: Readonly<Record<string, Behaviour>>,
  options: RuntimeOptions = {},
  beside?: (memory: SharedArrayBuffer, at: KernelLayout) => Promise<void>,
  later: Readonly<Record<string, Behaviour>> = {},
): Made {
  const at = kernelLayout(SIZES)
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const { runtime, life, lastCalls, supplies, resolve, reject } = startLater(options, SEEN)
  const core = pageCore(kernel, modules)
  const files = new PageFiles(memory, at, lastCalls, core && new FilesInRust(core))
  for (const path of ["/bin", "/dev", "/etc", "/tmp"]) files.makeDirs(path)
  for (const path of Object.keys(programs)) files.putNow(path, WASM, RUNNABLE)
  // As in `System`: a page may not sleep.
  kernel.mutex.mayPark = false
  const own = new Kernel(memory, at, WORKER)
  // The file of a program is open while it runs, and its end closes it.
  const ownFiles = new Files(memory, at, WORKER + 1)
  own.handles = ownFiles
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const worker = FakeWorker.start(own, ownFiles, { ...programs, ...later })
  const sent: number[] = []
  const pending = new Pending(
    kernel,
    files,
    supplies,
    (ino, source, bytes) => {
      sent.push(bytes.buffer.byteLength)
      return files.patient(() => files.fillContents(ino, source, bytes))
    },
    core && new QuestionsInRust(core),
  )
  const bring: Machine["bring"] = (...file) => pending.bringContents(...file)
  worker.bring = bring
  const lanes = new FakeLanes(image)
  const compiled: string[] = []
  const placed: (readonly [number, readonly string[]])[] = []
  const machine: Machine = {
    kernel,
    files,
    core,
    image,
    watches: () => addedTo(kernel).watches,
    bring,
    openLanes: lanes.open,
    async compileAhead(path) {
      compiled.push(path)
      await Bun.sleep(1)
    },
    placeCopies: (...given) => void placed.push(given),
    packedProblem,
    stop: () => {
      pending.stop()
      worker.stop()
      return Promise.resolve(true)
    },
  }
  Promise.resolve(beside?.(memory, at)).then(() => resolve(machine), reject)
  return {
    runtime,
    files,
    worker: own,
    image,
    compiled,
    sent,
    pending,
    placed,
    started: worker.started,
    lanes,
    stopWorker: () => worker.stop(),
    loseWorkspace: () =>
      life?.ownership.lose({ reason: OwnerLossReason.StorageLost, message: "The storage is gone" }),
  }
}
