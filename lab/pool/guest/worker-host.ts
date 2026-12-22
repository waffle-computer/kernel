// What one pool Worker does: take a process from the table, run it to its end, take the next one.
//
// Fork placement:
//   "home": the child starts in the shell's own Worker, on a second instance. When it calls exec,
//           the new program goes to another Worker and the shell goes on here at once. If the child
//           has to sleep or runs long first, the captured shell moves to another Worker instead.
//   "stay": like "home", but the new program starts here too. A short one ends before the shell is
//           needed, so nothing leaves this Worker. The shell moves out if it sleeps or runs long.
//   "auto": "stay" for a command on its own, "home" for a stage of a pipeline.
//   "alone": like "stay", but nothing ever moves out: one Worker runs every process to its end, one
//           after the other. Only for comparison. A program that has to sleep hangs.
//   "away": the child's memory goes to another Worker through shared memory.
import type { ExecRequest, StringBlock } from "../../abi/calls.ts"
import { makeImports } from "../../abi/imports.ts"
import { clearSeat, NO_DEADLINE, type Placement, parkPlacement, type Seat } from "../../abi/placement.ts"
import { LEAVE } from "../../abi/trap.ts"
import { Guest } from "../../abi/wire.ts"
import { type Kernel } from "../kernel/kernel.ts"
import { Errno, exited, F, FileKind, Job, NONE, P, Signal, signaled } from "../kernel/layout.ts"
import { packStrings, unpackStrings } from "./args.ts"
import { type Host, PoolCalls } from "./calls.ts"
import type { Tree } from "./files.ts"
import { Companion, type ForkParts, Mode } from "./fork.ts"
import type { MemoryLimits } from "./given-memory.ts"
import { type GuestExports, Image, WASM_PAGE } from "./image.ts"

export enum ForkPlacement {
  Home = "home",
  Away = "away",
  Stay = "stay",
  Alone = "alone",
  Auto = "auto",
}
export interface Program {
  readonly name: string
  readonly module: WebAssembly.Module
  /** Set when the module takes its memory from the host. */
  readonly memory?: MemoryLimits
  /** Only for a program that can fork. */
  readonly fork?: ForkParts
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
  /** Longest sleep of a Worker without a break. Off by default. */
  readonly napMs?: number
  /** Leaves out the breaks of programs that compute, to show that they matter. */
  readonly sleepersOnly?: boolean
  /** Wasm pages a Worker may keep for later programs, its kept fork child included. */
  readonly keepPages?: number
  /** While all Workers together hold this many memories, none is kept for later. */
  readonly keepMemories?: number
  /** Blocks of 64 KiB per pipe. */
  readonly pipeBlocks?: number
  /** Pairs of (mark, time), with the next free pair counted in the first value. */
  readonly marks?: SharedArrayBuffer
}

/** Checkpoints a fork child may pass in the shell's Worker before the shell moves out. */
const HOME_CHECKPOINTS = 4
/** One checkpoint is 4,096 loop turns or calls of the program. */
const BREATH_CHECKPOINTS = 64
const CANNOT_START = 126
/**
 * How far a kept memory may grow. libc takes its heap from the end of the memory, so each program that
 * uses `malloc` adds at least a page, and memory never shrinks. Then the Worker takes a new one.
 */
const KEPT_GROWTH_PAGES = 16
const KEPT_MEMORIES = 4
/** Room for one shell, whose stack alone takes 128 pages, and a few small programs. */
const KEPT_PAGES = 200
/** Half of the 125 that Chromium allows per page. The rest is for programs that run at the same time. */
const KEPT_IN_ALL = 60
/**
 * How often to ask again for a memory. Chromium counts a dead one against its 125 until the Worker
 * that had it collects. An active Worker does so when it cannot get another. A sleeping one has to be
 * woken and asked.
 */
const ROOM_TRIES = 40
const ROOM_WAIT_MS = 25
/** Not a real one, because Chromium allows only 125 of them per page. */
const NO_MEMORY = { buffer: new ArrayBuffer(0) } as WebAssembly.Memory

export class WorkerHost implements Host {
  over = false
  /** Captured shells whose fork child runs here at the moment, outermost first. */
  private readonly captured: Image[] = []
  /** One seat and one memory view for whatever runs here, so one set of imports per program serves them all. */
  private readonly seat: Seat<Image>
  private readonly guest = new Guest()
  private readonly calls: PoolCalls
  private readonly placement: Placement<Image>
  private readonly imports = new Map<number, WebAssembly.Imports>()
  private readonly marks: Float64Array | undefined
  private readonly markCount: Int32Array | undefined
  /** A finished fork child's instance, kept for the next fork of the same program. */
  private spare: Image | undefined
  /** The process whose child ran on `spare`. */
  private spareParent = NONE
  /** Memories of programs that are over, for the next ones. Only for modules that take a memory. */
  private readonly memories: WebAssembly.Memory[] = []
  /** The memories counted in this Worker's row, and the pages of those it let go. */
  private held = new Set<WebAssembly.Memory>()
  private dropped = 0
  /** Memories let go since this Worker last asked for a collection. */
  private dead = 0
  private checkpoints = 0
  private turns = 0
  private readonly breathes: boolean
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
    kernel.onStarving = () => this.collect()
    this.startsHere = options.fork !== ForkPlacement.Home && options.fork !== ForkPlacement.Away
    this.breathes = !!options.napMs && !options.sleepersOnly
    this.movesOut = options.fork !== ForkPlacement.Alone
    if (options.pipeBlocks) kernel.pipeBlocks = options.pipeBlocks
    this.calls = options.trace ? traced(new PoolCalls(this), kernel.worker) : new PoolCalls(this)
    this.placement = parkPlacement(this.calls, (image) => this.park(image))
    this.seat = { proc: undefined as unknown as Image, dispatch: undefined, progress: 0, deadline: NO_DEADLINE, first: 0 }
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

  private importsOf(module: number): WebAssembly.Imports {
    const known = this.imports.get(module)
    if (known) return known
    const wanted = WebAssembly.Module.imports(this.programs[module]!.module).filter(({ kind }) => kind === "function")
    const made = makeImports(wanted, this.seat, this.guest, this.calls, this.placement)
    this.imports.set(module, made)
    return made
  }

  private park(image: Image): void {
    const { kernel, calls } = this
    const limit = calls.deadline === Infinity ? Infinity : Math.max(0, calls.deadline - performance.now())
    const seen = kernel.parkedAt
    calls.deadline = Infinity
    if (this.movesOut && this.captured.length > 0) this.moveCaptured()
    this.account(image)
    kernel.parkedAt = seen
    kernel.park(image.slot, this.options.spins, limit)
  }

  /** Runs jobs until there are none. */
  drain(): void {
    for (let slot = this.kernel.nextJob(); slot !== NONE; slot = this.kernel.nextJob()) {
      this.run(slot)
      this.account()
    }
    this.vacate()
  }

  /** Lets go of the last program. Its memory would otherwise live as long as the Worker sleeps. */
  private vacate(): void {
    this.seat.proc = undefined as unknown as Image
    this.seat.dispatch = undefined
    this.guest.bind(NO_MEMORY)
  }

  /**
   * Writes down which memories this Worker can reach. Called when that changes and before each sleep.
   * A program that grows its memory between two calls is counted at the next one.
   */
  private account(running?: Image): void {
    const images = this.captured.concat(running ?? [], this.spare ?? [])
    const held = new Set(images.map(({ exports }) => exports.memory).concat(this.memories))
    let pages = 0
    for (const { buffer } of held) pages += buffer.byteLength / WASM_PAGE
    for (const memory of this.held) {
      if (held.has(memory)) continue
      this.dead++
      this.dropped += memory.buffer.byteLength / WASM_PAGE
    }
    this.held = held
    this.kernel.setMemory(held.size, pages, this.dropped)
  }

  /** No engine has a call for this. But V8 collects in the Worker that asks for a Wasm memory in vain. */
  private collect(): void {
    if (this.dead === 0) return
    this.dead = 0
    try {
      new WebAssembly.Memory({ initial: 1, maximum: 1 })
      this.dead = 1
    } catch {
      // Collected, and still no room.
    }
  }

  /** Other Workers may have dead memories that count, so they are asked too. */
  private withRoom<T>(make: () => T): T {
    for (let tries = 0; ; tries++) {
      try {
        return make()
      } catch (error) {
        if (!(error instanceof RangeError) || tries === ROOM_TRIES) throw error
        this.kernel.starve(ROOM_WAIT_MS)
      }
    }
  }

  private instantiate(slot: number, module: number): Image {
    this.counts.instances++
    const { module: code, memory: limits } = this.programs[module]!
    const imports = this.importsOf(module)
    const all = limits ? { ...imports, env: { ...imports.env, memory: this.takeMemory(limits) } } : imports
    const instance = this.withRoom(() => new WebAssembly.Instance(code, all))
    return new Image(slot, module, instance.exports as unknown as GuestExports)
  }

  /** A zeroed memory. It may be larger than the program asks for, as if the program had grown it. */
  private takeMemory({ initial, maximum }: MemoryLimits): WebAssembly.Memory {
    const best = this.memories.findIndex(({ buffer }) => {
      const extra = buffer.byteLength / WASM_PAGE - initial
      return extra >= 0 && extra <= KEPT_GROWTH_PAGES
    })
    if (best < 0) return this.withRoom(() => new WebAssembly.Memory({ initial, maximum }))
    const memory = this.memories.splice(best, 1)[0]!
    new Uint8Array(memory.buffer).fill(0)
    return memory
  }

  /** The program has left, so nothing runs on its memory again. */
  private keepMemory(image: Image): void {
    const { memory } = this.programs[image.module]!
    if (!memory) return
    const pages = image.exports.memory.buffer.byteLength / WASM_PAGE
    if (pages - memory.initial > KEPT_GROWTH_PAGES) return
    if (this.kernel.memoryHeld().memories > (this.options.keepMemories ?? KEPT_IN_ALL)) return
    this.memories.unshift(image.exports.memory)
    if (this.memories.length > KEPT_MEMORIES) this.memories.pop()
    this.trim()
  }

  /** Gives up the largest memories until the rest is within the limit. Small programs are started most. */
  private trim(): void {
    const { keepPages = KEPT_PAGES } = this.options
    const size = ({ buffer }: WebAssembly.Memory) => buffer.byteLength / WASM_PAGE
    let pages = this.spare ? size(this.spare.exports.memory) : 0
    for (const memory of this.memories) pages += size(memory)
    while (pages > keepPages && this.memories.length > 0) {
      const largest = this.memories.reduce((best, memory, i, all) => (size(memory) > size(all[best]!) ? i : best), 0)
      pages -= size(this.memories.splice(largest, 1)[0]!)
    }
  }

  /** Points the shared imports at `image`. */
  private occupy(image: Image): void {
    const { seat } = this
    clearSeat(seat)
    seat.proc = image
    seat.dispatch = image.exports.__waffle_signal_dispatch
    this.guest.bind(image.exports.memory)
    this.over = false
    this.checkpoints = 0
  }

  /** Links the code that replays a captured stack. Each instance needs it once. */
  private link(image: Image): void {
    const { fork } = this.programs[image.module]!
    if (image.linked || !fork) return
    const { runtime_proc } = this.importsOf(image.module) as Record<string, WebAssembly.ModuleImports>
    const reserved = Object.entries(image.exports).filter(([name]) => name.startsWith(Companion.reserved_export_prefix))
    const copies = new WebAssembly.Instance(fork.companion, {
      env: { memory: image.exports.memory },
      runtime_proc: runtime_proc!,
      [Companion.main_module]: Object.fromEntries(reserved) as WebAssembly.ModuleImports,
    }).exports
    const table = image.exports.__wafflify_copies!
    for (const ordinal of fork.ordinals) table.set(ordinal, copies[`${Companion.copy_export_prefix}${ordinal}`])
    image.linked = true
  }

  forkReserve(): number {
    this.mark(Mark.ForkCalled)
    this.link(this.seat.proc)
    return 0
  }

  private start(slot: number): Image {
    const { kernel } = this
    const job = kernel.takeJob(slot)
    const data = kernel.data(job.block, job.bytes)
    if (job.kind === Job.Resume) {
      const image = this.instantiate(slot, job.module)
      image.growTo(job.from + job.bytes)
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

  private program(slot: number, module: number, args: StringBlock, env: StringBlock): Image {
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
    this.occupy(image)
    this.account(image)
    // A signal may have come while the process waited for this Worker.
    if (this.calls.gone(image)) return this.afterEnd(image)
    try {
      if (image.arena) image.rewind(this.programs[image.module]!.fork!)
      image.exports._start()
    } catch (error) {
      if (error !== LEAVE && !this.over) this.crashed(image, error)
      return this.afterEnd(image)
    }
    if (!this.over && image.exports.__wafflify_state?.() === Mode.CAPTURED) return this.fork(image)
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
    if (shell && this.options.reuse && image.linked) {
      this.spare = image
      this.spareParent = this.kernel.proc(shell.slot, P.Pid)
      this.trim()
    } else this.keepMemory(image)
    if (!next) return shell
    this.counts.execs++
    if (shell && this.startsHere && !this.isStage(image.slot, shell.slot)) {
      this.captured.push(shell)
      this.mark(Mark.Sent)
      this.mark(Mark.Taken)
      return this.replace(image.slot, next.module, next.record)
    }
    if (shell) {
      this.send(image.slot, next.module, next.record)
      this.mark(Mark.Sent)
      return shell
    }
    return this.replace(image.slot, next.module, next.record)
  }

  /** The second half of `exec`. The old program is gone, so a failure ends the process, as on Linux. */
  private replace(slot: number, module: number, record: Uint8Array): Image | undefined {
    const { args, env } = unpackStrings(record)
    try {
      return this.program(slot, module, args, env)
    } catch (error) {
      console.log(`cannot exec: ${String(error)}`)
      this.kernel.end(slot, signaled(Signal.KILL))
      return this.captured.pop()
    }
  }

  /** Its input or output is a pipe that the shell itself does not have there. Such a program will wait. */
  private isStage(slot: number, shell: number): boolean {
    if (this.options.fork !== ForkPlacement.Auto) return false
    return this.pipedApart(slot, shell, 0) || this.pipedApart(slot, shell, 1)
  }

  private pipedApart(slot: number, shell: number, fd: number): boolean {
    const { kernel } = this
    const file = kernel.file(slot, fd)
    if (file < 0 || file === kernel.file(shell, fd)) return false
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    return kind === FileKind.PipeRead || kind === FileKind.PipeWrite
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
    this.kernel.prepareExec(this.seat.proc.slot)
  }

  checkpoint(): void {
    // A program that computes never sleeps, so its Worker would never nap.
    if (this.breathes && ++this.turns % BREATH_CHECKPOINTS === 0) this.kernel.breathe()
    if (this.movesOut && this.captured.length > 0 && ++this.checkpoints > HOME_CHECKPOINTS) this.moveCaptured()
  }

  // Fork

  private fork(shell: Image): Image {
    const { kernel } = this
    this.counts.forks++
    this.mark(Mark.Captured)
    const arena = shell.exports.__wafflify_arena!()
    shell.arena = arena
    const away = this.options.fork === ForkPlacement.Away
    const child = away ? undefined : this.childInstance(shell)
    if (!away && !child) {
      shell.forkResult = -Errno.NOMEM
      return shell
    }
    const slot = kernel.fork(shell.slot)
    if (slot < 0) {
      shell.forkResult = slot
      return shell
    }
    shell.forkResult = kernel.proc(slot, P.Pid)
    if (!child) {
      this.sendMemory(shell, slot, 0)
      return shell
    }
    child.slot = slot
    shell.refresh()
    const from = shell.liveFrom(this.programs[shell.module]!.fork!)
    child.bytes.set(shell.bytes.subarray(from), from)
    child.arena = arena
    child.forkResult = 0
    this.captured.push(shell)
    this.mark(Mark.ChildReady)
    return child
  }

  /**
   * The whole live part is overwritten and rewinding restores the globals. What stays is the unused
   * stack below. It may hold bytes of the last child, which only another shell must not see.
   */
  private childInstance(shell: Image): Image | undefined {
    const { spare } = this
    const size = shell.exports.memory.buffer.byteLength
    this.spare = undefined
    if (spare && spare.module === shell.module && spare.exports.memory.buffer.byteLength <= size) {
      const image = new Image(NONE, shell.module, spare.exports)
      if (this.spareParent !== this.kernel.proc(shell.slot, P.Pid)) image.bytes.fill(0)
      image.linked = spare.linked
      image.growTo(size)
      return image
    }
    try {
      const image = this.instantiate(NONE, shell.module)
      this.link(image)
      image.growTo(size)
      return image
    } catch (error) {
      console.log(`cannot fork: ${String(error)}`)
      return undefined
    }
  }

  /** Copies an image's live memory into shared blocks and lets `slot` continue from it elsewhere. */
  private sendMemory(image: Image, slot: number, value: number): void {
    const { kernel } = this
    image.refresh()
    const from = image.liveFrom(this.programs[image.module]!.fork!)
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

/** Logs every call and its answer. */
function traced(calls: PoolCalls, worker: number): PoolCalls {
  return new Proxy(calls, {
    get(target, name) {
      const value = Reflect.get(target, name, target)
      if (typeof value !== "function" || name === "deliverable" || name === "gone") return value
      return (image: Image, ...rest: unknown[]) => {
        const result: unknown = value.call(target, image, ...rest)
        const shown = rest.map((item) => (typeof item === "object" ? "{}" : String(item))).join(", ")
        console.log(`${worker}/${image?.slot} ${String(name)}(${shown}) = ${String(result)}`)
        return result
      }
    },
  })
}
