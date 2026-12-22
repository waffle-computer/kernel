// What one pool Worker does: take a process from the table, run it to its end, take the next one.
//
// Fork placement:
//   "home": the child starts in the shell's own Worker, on a second instance. When it calls exec,
//           the new program goes to another Worker and the shell goes on here at once. If the child
//           has to sleep or runs long first, the captured shell moves to another Worker instead.
//   "stay": like "home", but the new program starts here too. A short one ends before the shell is
//           needed, so nothing leaves this Worker. The shell moves out if it sleeps or runs long.
//   "alone": like "stay", but nothing ever moves out: one Worker runs every process to its end, one
//           after the other. Only for comparison. A program that has to sleep hangs.
//   "away": the child's memory goes to another Worker through shared memory.
import { type Kernel } from "../kernel/kernel.ts"
import { Errno, exited, Job, NONE, P, Signal, signaled } from "../kernel/layout.ts"
import { createImports, LEAVE, type ExecRequest, type Host } from "./abi.ts"
import { packStrings, unpackStrings } from "./args.ts"
import type { Tree } from "./files.ts"
import { Image } from "./image.ts"

export enum ForkPlacement {
  Home = "home",
  Away = "away",
  Stay = "stay",
  Alone = "alone",
}
export interface Program {
  readonly name: string
  readonly module: WebAssembly.Module
  /** The replay code of a program that can fork. */
  readonly companion?: WebAssembly.Module
}
/** Points in one command's life, in order. */
export enum Mark {
  ForkCalled = 0,
  Captured = 1,
  ChildReady = 2,
  ExecCalled = 3,
  Sent = 4,
  Taken = 5,
  Instantiated = 6,
  Ended = 7,
  Collected = 8,
}
export interface HostOptions {
  readonly fork: ForkPlacement
  /** Run each fork child on the instance the last one left behind. */
  readonly reuse: boolean
  readonly spins: number
  readonly trace: boolean
  /** Blocks of 64 KiB per pipe. */
  readonly pipeBlocks?: number
  /** Pairs of (mark, time), with the next free pair counted in the first value. */
  readonly marks?: SharedArrayBuffer
}

const CAPTURED = 3
const WASM_PAGE = 65536
/** Checkpoints a fork child may pass in the shell's Worker before the shell moves out. */
const HOME_CHECKPOINTS = 4
const ARENA_TOP = 20
const GLOBALS_MARKER = 0xffff_ffff
const TRAILER_BYTES = 8
const CANNOT_START = 126
const RESERVED = "__wafflify_"
const MAIN = "__wafflify_main"

export class WorkerHost implements Host {
  current!: Image
  over = false
  readonly spins: number
  readonly trace: Host["trace"]
  /** Captured shells whose fork child runs here at the moment, outermost first. */
  private readonly captured: Image[] = []
  private readonly imports: Record<string, Record<string, WebAssembly.ImportValue>>
  private readonly complete = new Set<number>()
  private readonly marks: Float64Array | undefined
  private readonly markCount: Int32Array | undefined
  /** A finished fork child's instance, kept for the next fork of the same program. */
  private spare: Image | undefined
  private checkpoints = 0
  private readonly startsHere: boolean
  private readonly movesOut: boolean
  private next: { module: number; record: Uint8Array } | undefined
  readonly counts = { forks: 0, execs: 0, moved: 0, instances: 0, programs: 0 }

  constructor(
    readonly kernel: Kernel,
    readonly tree: Tree,
    readonly programs: readonly (Program | undefined)[],
    private readonly options: HostOptions,
  ) {
    this.spins = options.spins
    this.startsHere = options.fork === ForkPlacement.Stay || options.fork === ForkPlacement.Alone
    this.movesOut = options.fork !== ForkPlacement.Alone
    if (options.pipeBlocks) kernel.pipeBlocks = options.pipeBlocks
    this.trace = options.trace
      ? (name, args, result) => console.log(`${kernel.worker}/${this.current.slot} ${name}(${args.join(", ")}) = ${String(result)}`)
      : undefined
    this.imports = createImports(this)
    if (!options.marks) return
    this.marks = new Float64Array(options.marks)
    this.markCount = new Int32Array(options.marks, 0, 1)
  }

  mark(kind: Mark): void {
    const { marks, markCount } = this
    if (!marks) return
    const at = 1 + Atomics.add(markCount!, 0, 1) * 2
    if (at + 1 >= marks.length) return
    marks[at] = kind
    marks[at + 1] = performance.timeOrigin + performance.now()
  }

  /** Calls the stub does not know answer "not supported" instead of stopping the start. */
  private fill(module: number): WebAssembly.Imports {
    if (this.complete.has(module)) return this.imports
    this.complete.add(module)
    for (const { module: from, name, kind } of WebAssembly.Module.imports(this.programs[module]!.module))
      if (kind === "function") (this.imports[from] ??= {})[name] ??= () => Errno.NOSYS
    return this.imports
  }

  /** Runs jobs until there are none. */
  drain(): void {
    for (let slot = this.kernel.nextJob(); slot !== NONE; slot = this.kernel.nextJob()) this.run(slot)
  }

  private instantiate(slot: number, module: number): Image {
    const image = new Image(slot, module)
    this.counts.instances++
    image.attach(new WebAssembly.Instance(this.programs[module]!.module, this.fill(module)))
    return image
  }

  /** Links the code that replays a captured stack. Each instance needs it once. */
  private link(image: Image): void {
    const companion = this.programs[image.module]!.companion
    if (image.linked || !companion) return
    const { exports, memory } = image
    const main = Object.fromEntries(Object.entries(exports).filter(([name]) => name.startsWith(RESERVED)))
    const { runtime_proc } = this.imports
    const linked = new WebAssembly.Instance(companion, { env: { memory }, runtime_proc: runtime_proc!, [MAIN]: main as WebAssembly.ModuleImports })
    const table = exports.__wafflify_copies!
    for (const [name, copy] of Object.entries(linked.exports))
      if (/^c\d+$/.test(name)) table.set(Number(name.slice(1)), copy)
    image.linked = true
  }

  forkReserve(): number {
    this.mark(Mark.ForkCalled)
    this.link(this.current)
    return 0
  }

  private start(slot: number): Image {
    const { kernel } = this
    const job = kernel.takeJob(slot)
    const data = kernel.data(job.block, job.bytes)
    if (job.kind === Job.Resume) {
      const image = this.instantiate(slot, job.module)
      const pages = (job.from + job.bytes - image.memory.buffer.byteLength) / WASM_PAGE
      if (pages > 0) image.memory.grow(pages)
      image.refresh()
      image.bytes.set(data, job.from)
      this.link(image)
      image.arena = job.arena
      image.forkResult = job.value
      kernel.finishJob(slot)
      return image
    }
    this.mark(Mark.Taken)
    const { args, env } = unpackStrings(data)
    kernel.finishJob(slot)
    return this.program(slot, job.module, args, env)
  }

  private program(slot: number, module: number, args: Uint8Array[], env: Uint8Array[]): Image {
    const image = this.instantiate(slot, module)
    image.args = args
    image.env = env
    this.counts.programs++
    this.mark(Mark.Instantiated)
    return image
  }

  private run(slot: number): void {
    let image: Image | undefined
    try {
      image = this.start(slot)
    } catch (error) {
      console.log(`cannot start: ${String(error)}`)
      this.kernel.end(slot, exited(CANNOT_START))
      return
    }
    while (image) image = this.step(image)
  }

  /** Runs `image` until it ends, forks or execs. Answers what this Worker runs next. */
  private step(image: Image): Image | undefined {
    this.current = image
    this.over = false
    this.checkpoints = 0
    try {
      if (image.arena) image.exports.__wafflify_rewind!(image.arena)
      image.arena = 0
      image.exports._start()
    } catch (error) {
      if (error !== LEAVE && !this.over) this.crashed(image, error)
      return this.afterEnd(image)
    }
    if (!this.over && image.exports.__wafflify_state?.() === CAPTURED) return this.fork(image)
    if (!this.over) this.kernel.end(image.slot, exited(0))
    return this.afterEnd(image)
  }

  private crashed(image: Image, error: unknown): void {
    if (this.options.trace) console.log(`crash ${String((error as Error).stack ?? error)}`)
    this.kernel.end(image.slot, signaled(Signal.SEGV))
  }

  private afterEnd(image: Image): Image | undefined {
    if (!this.next) this.mark(Mark.Ended)
    const next = this.next
    this.next = undefined
    const shell = this.captured.pop()
    if (shell && this.options.reuse && image.linked) this.spare = image
    if (!next) return shell
    this.counts.execs++
    if (shell && this.startsHere) {
      this.captured.push(shell)
      this.mark(Mark.Sent)
      this.mark(Mark.Taken)
      const { args, env } = unpackStrings(next.record)
      return this.program(image.slot, next.module, args, env)
    }
    if (shell) {
      this.send(image.slot, next.module, next.record)
      this.mark(Mark.Sent)
      return shell
    }
    const { args, env } = unpackStrings(next.record)
    return this.program(image.slot, next.module, args, env)
  }

  private send(slot: number, module: number, record: Uint8Array): void {
    const { kernel } = this
    const block = kernel.reserve(slot, record.length)
    if (block === NONE) throw new Error("no shared block for arguments")
    kernel.data(block, record.length).set(record)
    kernel.dispatchJob(slot, { kind: Job.Exec, module, block, value: 0, bytes: record.length, arena: 0, from: 0 })
  }

  // Host for the imports

  collected(): void {
    this.mark(Mark.Collected)
  }

  exec(request: ExecRequest, module: number): void {
    this.mark(Mark.ExecCalled)
    const { env } = request
    const list = Array.isArray(env) ? (env as string[]) : Object.entries(env).map(([name, value]) => `${name}=${value}`)
    this.next = { module, record: packStrings(request.argv, list) }
    this.kernel.prepareExec(this.current.slot)
  }

  checkpoint(): void {
    if (this.movesOut && this.captured.length > 0 && ++this.checkpoints > HOME_CHECKPOINTS) this.moveCaptured()
  }

  beforeSleep(): void {
    if (this.movesOut && this.captured.length > 0) this.moveCaptured()
  }

  // Fork

  private fork(shell: Image): Image {
    const { kernel } = this
    this.counts.forks++
    this.mark(Mark.Captured)
    const arena = shell.exports.__wafflify_arena!()
    shell.arena = arena
    const slot = kernel.fork(shell.slot)
    if (slot < 0) {
      shell.forkResult = slot
      return shell
    }
    shell.forkResult = kernel.proc(slot, P.Pid)
    if (this.options.fork === ForkPlacement.Away) {
      this.sendMemory(shell, slot, 0)
      return shell
    }
    const child = this.childInstance(shell, slot)
    shell.refresh()
    const from = liveFrom(shell, arena)
    child.bytes.set(shell.bytes.subarray(from), from)
    child.arena = arena
    child.forkResult = 0
    this.captured.push(shell)
    this.mark(Mark.ChildReady)
    return child
  }

  /** The whole live part is overwritten, and rewinding restores the globals, so reuse is safe. */
  private childInstance(shell: Image, slot: number): Image {
    const { spare } = this
    const size = shell.memory.buffer.byteLength
    this.spare = undefined
    if (spare && spare.module === shell.module && spare.memory.buffer.byteLength <= size) {
      const image = new Image(slot, shell.module)
      image.exports = spare.exports
      image.memory = spare.memory
      image.linked = spare.linked
      growTo(image, size)
      return image
    }
    const image = this.instantiate(slot, shell.module)
    this.link(image)
    growTo(image, size)
    return image
  }

  /** Copies an image's live memory into shared blocks and lets `slot` continue from it elsewhere. */
  private sendMemory(image: Image, slot: number, value: number): void {
    const { kernel } = this
    image.refresh()
    const from = liveFrom(image, image.arena)
    const bytes = image.bytes.length - from
    const block = kernel.reserve(slot, bytes)
    if (block === NONE) throw new Error("no shared blocks for a fork")
    kernel.data(block, bytes).set(image.bytes.subarray(from))
    kernel.dispatchJob(slot, { kind: Job.Resume, module: image.module, block, value, bytes, arena: image.arena, from })
  }

  /** The fork child keeps this Worker, so every captured shell below it continues in another one. */
  private moveCaptured(): void {
    for (const shell of this.captured.splice(0)) {
      this.counts.moved++
      this.sendMemory(shell, shell.slot, shell.forkResult)
    }
  }
}

function growTo(image: Image, size: number): void {
  const missing = (size - image.memory.buffer.byteLength) / WASM_PAGE
  if (missing > 0) image.memory.grow(missing)
  image.refresh()
}

/**
 * Where live memory starts. The stack grows down from below all data, so nothing under the saved
 * stack pointer counts. The pointer is the first global in the image on top of the arena.
 */
function liveFrom(image: Image, arena: number): number {
  const { view } = image
  const top = view.getUint32(arena + ARENA_TOP, true)
  if (view.getUint32(top - 4, true) !== GLOBALS_MARKER) throw new Error("no globals on the arena")
  const payload = view.getUint32(top - TRAILER_BYTES, true)
  return view.getUint32(top - TRAILER_BYTES - payload, true)
}
