/** A runtime on real tables, whose Worker is played by this thread. Its programs are functions. */
import { unpackStart } from "../../../../kernel/worker/start-request.ts"
import type { ExecRequest, StringBlock } from "../../../../kernel/abi/calls.ts"
import { interpreterOf } from "../../../../kernel/abi/exec-request.ts"
import { newTables } from "../../../../kernel/core/tables.ts"
import { addedTo } from "../../../../kernel/core-install.ts"
import { SystemImage } from "../../../../kernel/late/system-image.ts"
import { createRuntime } from "../../../../kernel/page/api/start.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"
import {
  Errno,
  exited,
  F,
  Files,
  FileType,
  hasBegun,
  Kernel,
  type KernelLayout,
  kernelLayout,
  newMemory,
  newStat,
  NONE,
  notStarted,
  OpenFlag,
  P,
  PAGE_OWNER,
  rootFilesOf,
  ROOT_INO,
  SharedStore,
  signaled,
  USER,
  WOULD_BLOCK,
  wordsOf,
} from "../../core.ts"
import { coreNamed, modulesFor } from "../../core/builds.ts"
import { coreFile } from "../../core/files.ts"

const WORKER = 1
const SIZES = { pages: 512, processes: 64 }
/** With `LAB_CORE=rust` the page asks that core, as far as it can. The programs still ask TypeScript. */
const compiled = await modulesFor(coreNamed(process.env.LAB_CORE), coreFile, kernelLayout(SIZES))
const PIPE_BYTES = 65536
const WASM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const RUNNABLE = 0o755
const MOST_SCRIPTS = 5
const SCRIPT_LINE = 256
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
    const found = this.find(cwd, request)
    if (typeof found === "number") return kernel.end(slot, notStarted(-found))
    hasBegun(kernel, slot)
    const program = this.programOf(slot, found, linesOf(request.environ))
    const path = found[0]!
    this.started.push(path)
    await this.play(slot, () => this.programs[path]!(program))
  }
  private headOf(path: string): Uint8Array {
    const { files } = this
    const head = new Uint8Array(SCRIPT_LINE)
    const handle = files.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.QUIET, 0)
    const length = files.read(handle, head, 0)
    files.close(handle)
    return head.subarray(0, length)
  }
  /** The arguments of what runs in the end, or why nothing can. */
  private find(cwd: string, { executable, argv }: ExecRequest): readonly string[] | number {
    const { files } = this
    files.actFor(USER, USER)
    const stat = newStat()
    const folder = files.stat(ROOT_INO, cwd, true, stat)
    if (folder < 0) return folder
    if (stat.type !== FileType.DIR) return -Errno.NOTDIR
    let found = linesOf(argv)
    for (let path = executable, scripts = 0; scripts < MOST_SCRIPTS; scripts++) {
      const errno = files.stat(ROOT_INO, path, true, stat)
      if (errno < 0) return errno
      if (!files.mayRun(stat.row)) return -Errno.ACCES
      const head = this.headOf(path)
      if (WASM.every((byte, at) => head[at] === byte)) return found
      const names = interpreterOf(head)
      if (!names) return -Errno.NOEXEC
      found = names.concat(path, found.slice(1))
      path = names[0]!
    }
    return -Errno.LOOP
  }
  private async play(slot: number, behaviour: () => Promise<number>): Promise<void> {
    const { kernel } = this
    try {
      kernel.end(slot, exited(await behaviour()))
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
  readonly files: Files
  /** Paths of the programs that have begun. */
  readonly started: readonly string[]
}
/** `beside` is there before the page makes its first call. */
export function makeRuntime(
  programs: Readonly<Record<string, Behaviour>>,
  options: RuntimeOptions = {},
  beside?: (memory: SharedArrayBuffer, at: KernelLayout) => Promise<void>,
): Made {
  const at = kernelLayout(SIZES)
  const core = compiled && { ...compiled, tables: newTables(at) }
  const memory = core ? wordsOf(core) : newMemory(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  for (const path of ["/bin", "/etc", "/tmp"]) files.makeDirs(path)
  for (const path of Object.keys(programs)) files.putNow(path, WASM, RUNNABLE)
  // As in `System`: a page may not sleep.
  files.lock.mayPark = kernel.mutex.mayPark = false
  const own = new Kernel(memory, at, WORKER)
  // The file of a program is open while it runs, and its end closes it.
  const ownFiles = new Files(memory, at, WORKER + 1)
  own.handles = ownFiles
  const worker = FakeWorker.start(own, ownFiles, programs)
  const runtime = createRuntime(options, async () => {
    await beside?.(memory, at)
    return {
      kernel,
      files,
      image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
      filesInRust: rootFilesOf(kernel, core),
      watches: () => addedTo(kernel).watches,
      stop: () => {
        worker.stop()
        return Promise.resolve(true)
      },
    }
  })
  return { runtime, files, started: worker.started }
}
