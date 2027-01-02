/** A runtime on real tables, whose Worker is played by this thread. Its programs are functions. */
import { makeTask, type Task } from "../../../../kernel/worker/task/task.ts"
import { endProcess, forkProcess } from "../../processes.ts"
import { fillOnPage } from "../../../../kernel/page/own/fill-on-page.ts"
import { unpackStart } from "../../../../kernel/worker/start-request.ts"
import { BLOCK, type ExecRequest, type StringBlock } from "../../../../kernel/abi/calls.ts"
import { HEAD_BYTES, interpreterOf } from "../../../../kernel/abi/exec-request.ts"
import { CannotBring, Pending } from "../../../../kernel/late/pending.ts"
import { hexOf } from "../../../../kernel/late/source.ts"
import type { PageAdapter } from "../../../../kernel/lane/adapters.ts"
import { SystemImage } from "../../../../kernel/late/system-image.ts"
import type { PageView } from "../../../../kernel/page/api/life/parking.ts"
import type { Machine } from "../../../../kernel/page/api/page.ts"
import { Making, type Order } from "../../../../kernel/core/making.ts"
import type { PageFiles } from "../../../../kernel/page/page-files.ts"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { packedProblem } from "../../../../kernel/worker/packed.ts"
import { isWasm } from "../../../../kernel/worker/program-file.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"
import { Durable } from "../../../../kernel/tables/store.ts"
import { Errno, exited, NONE, P, signaled } from "../../../../kernel/tables/layout.ts"
import { expectProgramClosed } from "../../program-files.ts"
import { programsFor } from "../../../../kernel/worker/starting.ts"
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { formatFiles } from "../../core.ts"
import { completed, selectedCore } from "../../host-reply.ts"
import { isBeginning } from "../../../../kernel/tables/apps.ts"
import { type KernelLayout, kernelLayout } from "../../../../kernel/tables/memory.ts"
import { notStarted } from "../../../../kernel/abi/child-status.ts"
import { Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { OwnerLossReason } from "../../../../vfs/runtime-error.ts"
import { ProgramBytes } from "../../../../kernel/page/fork/program-bytes.ts"
import type { World } from "../../world.ts"
import { type Beside, isLeaving, isWaiting, Someone, workerOn } from "../beside.ts"
import { pageTables } from "../page-store.ts"
import { memoryFor } from "./memory.ts"
import { startLater } from "./start-later.ts"

const WORKER = 1
const SIZES = { pages: 512, processes: 64 }
const PIPE_BYTES = 65536
/** A pipe takes so much at once or nothing, so a write that has to wait can be made again. */
const ATOMIC_BYTES = 4096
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
  readonly calls: Someone
  /** The answer of such a call, which is made again while it has to wait. */
  until<T>(call: () => T): Promise<T>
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
  forkAnswer: number | undefined
  /** Puts the contents into a file that waits for them. A real Worker asks the page for that. */
  bring: Machine["bring"] = () => Promise.resolve(-Errno.IO)
  private readonly kernel: WorkerInRust
  private readonly files: ReturnType<typeof programsFor>
  private constructor(
    private readonly world: World,
    private readonly programs: Readonly<Record<string, Behaviour>>,
  ) {
    this.kernel = world.kernel
    this.files = programsFor(world.calls)
  }

  static start(world: World, programs: Readonly<Record<string, Behaviour>>): FakeWorker {
    const worker = new FakeWorker(world, programs)
    world.jobs.begin()
    void worker.work()
    return worker
  }
  stop(): void {
    this.isOver = true
  }
  private async work(): Promise<void> {
    while (!this.isOver) {
      for (let slot = this.world.jobs.nextJob(); slot !== NONE; slot = this.world.jobs.nextJob())
        void this.live(slot)
      await Bun.sleep(1)
    }
  }
  private async live(slot: number): Promise<void> {
    const { kernel } = this
    const { block, bytes } = kernel.takeJob(slot)
    const { cwd, request } = unpackStart(kernel.data(block, bytes).slice())
    this.world.jobs.finishJob(slot)
    await this.play(slot, async () => {
      const found = await this.find(slot, cwd, request)
      if (typeof found === "number") return notStarted(-found)
      this.begins(slot)
      const program = this.programOf(slot, found, linesOf(request.environ))
      const path = found[0]!
      this.world.programs.runs(slot, {
        path,
        args: encoder.encode(`${found.join("\0")}\0`),
        name: path,
      })
      this.started.push(path)
      return exited(await this.programs[path]!(program))
    })
  }
  /** As a real Worker says it: only the first program of an app has something to tell. */
  private begins(slot: number): void {
    const { kernel } = this
    const core = selectedCore(kernel)
    if (!isBeginning(kernel, slot)) return
    completed(core.hasBegun(slot), "say that the app has begun")
    if (isBeginning(kernel, slot)) throw new Error(`the app in slot ${slot} has not begun`)
  }
  private taskOf(slot: number): Task {
    return makeTask(slot, this.kernel.proc(slot, P.Pid))
  }
  /** Does `work` again while it has to wait. A program that hasn't begun yet learns first why it can't start, and then that it was killed. */
  private async again<T>(work: () => T, check = (): void => this.checkOver()): Promise<T> {
    for (;;) {
      check()
      try {
        const result = work()
        if (result !== BLOCK) return result
      } catch (error) {
        if (isLeaving(error)) throw new Killed()
        if (!isWaiting(error)) throw error
      }
      await Bun.sleep(1)
    }
  }
  /** The arguments of what runs in the end, or why nothing can. */
  private async find(
    slot: number,
    cwd: string,
    { executable, argv }: ExecRequest,
  ): Promise<readonly string[] | number> {
    const { calls } = this.world
    const by = new Unfinished(slot)
    const errno = await this.again(() => calls.workIn(this.taskOf(slot), cwd, by))
    if (errno < 0) return errno
    let found = linesOf(argv)
    for (let path = executable, scripts = 0; scripts < MOST_SCRIPTS; scripts++) {
      const head = await this.headOf(slot, path)
      if (typeof head === "number") return head
      if (isWasm(head)) return found
      const names = interpreterOf(head)
      if (!names) return -Errno.NOEXEC
      found = names.concat(path, found.slice(1))
      path = names[0]!
    }
    return -Errno.LOOP
  }
  /** The first bytes of a program, or why it can't start. What is still to come of it is brought before. */
  private async headOf(slot: number, path: string): Promise<Uint8Array | number> {
    const { files } = this
    const by = new Unfinished(slot)
    for (;;) {
      const facts = await this.again(() => files.open(this.taskOf(slot), path, by))
      if (typeof facts === "number") return facts
      const { handle, row, source } = facts
      try {
        if (!source) return await this.readHead(slot, handle, by)
      } finally {
        files.close(slot, handle, by)
        expectProgramClosed(this.world.calls, handle)
      }
      const errno = await this.brought(slot, row, source)
      if (errno < 0) return errno
    }
  }
  private async readHead(
    slot: number,
    handle: number,
    by: Unfinished,
  ): Promise<Uint8Array | number> {
    const head = new Uint8Array(HEAD_BYTES)
    const length = await this.again(() => this.files.read(slot, handle, head, 0, by))
    if (!Number.isInteger(length) || length > head.length)
      throw new Error(`invalid program header length: ${length}`)
    return length < 0 ? length : head.subarray(0, length)
  }
  /** Brings the contents of a file. 0, or why they do not come. */
  private async brought(slot: number, row: number, source: Int32Array): Promise<number> {
    let result: number | undefined
    void this.bring(row, source, NEVER)
      .catch((error: unknown) => (error instanceof CannotBring ? -error.errno : -Errno.IO))
      .then((errno) => (result = errno))
    while (result === undefined) {
      await Bun.sleep(1)
      this.checkKilled(slot)
    }
    return result
  }
  /** `behaviour` answers the status word. */
  private async play(slot: number, behaviour: () => Promise<number>): Promise<void> {
    const { kernel } = this
    try {
      endProcess(kernel, slot, await behaviour())
    } catch (error) {
      // The second one comes from a call that a program makes without waiting for its answer.
      if (!(error instanceof Killed || isLeaving(error))) throw error
      if (!this.isOver) endProcess(kernel, slot, signaled(kernel.proc(slot, P.Kill)))
    }
  }
  private programOf(slot: number, argv: readonly string[], env: readonly string[]): FakeProgram {
    const { kernel } = this
    const calls = new Someone(this.world, this.taskOf(slot))
    const until = <T>(call: () => T): Promise<T> => this.again(call, () => this.checkKilled(slot))
    const isClosed = (fd: number): boolean => kernel.file(slot, fd) < 0
    return {
      argv,
      env,
      slot,
      calls,
      until,
      isClosed,
      mustGoOn: () => this.checkKilled(slot),
      read: async (fd) => {
        if (isClosed(fd)) return undefined
        const bytes = new Uint8Array(PIPE_BYTES)
        const count = await until(() => calls.readFrom(fd, bytes))
        return count > 0 ? bytes.subarray(0, count) : undefined
      },
      write: async (fd, given) => {
        const data = typeof given === "string" ? encoder.encode(given) : given
        for (let at = 0; at < data.length;) {
          const count = await until(() => calls.writeTo(fd, data.subarray(at, at + ATOMIC_BYTES)))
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
          const child = forkProcess(kernel, slot)
          this.forkAnswer = child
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
    this.checkOver()
    if (this.kernel.isEnding(slot)) throw new Killed()
  }
  private checkOver(): void {
    if (this.isOver) throw new Killed()
  }
}
function linesOf({ bytes, count }: StringBlock): string[] {
  return decoder.decode(bytes).split("\0").slice(0, count)
}

export interface Made {
  readonly runtime: Runtime
  readonly files: PageFiles
  /** Other programs, and root. */
  readonly beside: Beside
  /** The tables as the programs see them. */
  readonly worker: WorkerInRust
  /** What the Workers would know about programs. */
  readonly image: SystemImage
  /** Paths of the programs that the page wanted compiled before anybody started them. */
  readonly compiled: readonly string[]
  /** How large the buffers were in which contents went to the Workers. */
  readonly sent: readonly number[]
  /** Whom programs ask for files that come later. */
  readonly pending: Pending
  readonly programBytes: ProgramBytes
  /** Where the page says that files of copies for `fork` are, by the number of the program. */
  readonly placed: readonly (readonly [number, readonly string[]])[]
  /** The hashes of the programs that later pages will know. */
  readonly remembered: readonly string[]
  /** Paths of the programs that have begun. */
  readonly started: readonly string[]
  readonly forkAnswer: number | undefined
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
const FOLDERS: readonly Order[] = ["/bin", "/dev", "/etc", "/tmp"].map((path) => ({
  kind: Making.DIRECTORY,
  path,
}))
const programAt = (path: string): Order => ({
  kind: Making.TEXT,
  path,
  mode: RUNNABLE,
  bytes: WASM,
})
/** No program here maps a file, so the page finds all bytes in the store. */
const NO_PARTS: Parameters<typeof serveFiles>[1] = {
  get: () => undefined,
  request: () => Promise.resolve(Errno.IO),
}
const neverPublished = (): never => {
  throw new Error("nobody has mapped this file")
}
/** What `prepare` begins is there before the page makes its first call. The page itself installs the programs in `later`. */
export function makeRuntime(
  programs: Readonly<Record<string, Behaviour>>,
  options: RuntimeOptions = {},
  prepare?: (memory: SharedArrayBuffer, at: KernelLayout) => Promise<void>,
  later: Readonly<Record<string, Behaviour>> = {},
): Made {
  const at = kernelLayout(SIZES)
  const tables = memoryFor(at)
  const { memory } = tables
  formatFiles(memory, at, Durable.NO)
  const { runtime, life, lastCalls, supplies, resolve, reject } = startLater(options, SEEN)
  const { page, files, core, beside } = pageTables(at, tables, lastCalls)
  serveFiles(core, NO_PARTS, () => neverPublished)
  const own = workerOn(memory, at, WORKER, [])
  own.make(FOLDERS.concat(Object.keys(programs).map(programAt)))
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const worker = FakeWorker.start(own, { ...programs, ...later })
  const sent: number[] = []
  const fill = fillOnPage(files)
  const pending = new Pending(page, files, supplies, (ino, source, bytes) => {
    sent.push(bytes.buffer.byteLength)
    return fill(ino, source, bytes)
  })
  own.files.questions.tell = (question) => queueMicrotask(() => pending.ask(question))
  const bring: Machine["bring"] = (...file) => pending.bringContents(...file)
  worker.bring = bring
  const lanes = new FakeLanes(image)
  const compiled: string[] = []
  const programBytes = new ProgramBytes()
  const placed: (readonly [number, readonly string[]])[] = []
  const remembered: string[] = []
  const machine: Machine = {
    kernel: page,
    files,
    core,
    image,
    bring,
    serveGraphics: () => {},
    dropGraphics: () => {},
    openLanes: lanes.open,
    async compileAhead(program) {
      compiled.push(typeof program === "number" ? image.nameOf(program) : program)
      await Bun.sleep(1)
    },
    placeCopies: (...given) => void placed.push(given),
    offerBytes: (...given) => programBytes.offer(...given),
    remember: ({ source }) => void remembered.push(hexOf(source)),
    packedProblem,
    stop: () => {
      pending.stop()
      worker.stop()
      return Promise.resolve(true)
    },
  }
  Promise.resolve(prepare?.(memory, at)).then(() => resolve(machine), reject)
  return {
    runtime,
    files,
    beside,
    worker: own.kernel,
    image,
    compiled,
    sent,
    pending,
    placed,
    programBytes,
    remembered,
    started: worker.started,
    get forkAnswer() {
      return worker.forkAnswer
    },
    lanes,
    stopWorker: () => worker.stop(),
    loseWorkspace: () =>
      life?.ownership.lose({ reason: OwnerLossReason.StorageLost, message: "The storage is gone" }),
  }
}
