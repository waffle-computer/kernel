/**
 * Programs in an engine without JSPI. A program that waits puts its whole Worker to sleep. So one Worker runs
 * one program at a time, and a shell that waits behind its command moves to another Worker when the command
 * has to wait or runs long. Everything else, the tables included, is as in `suspend-host.ts`.
 */
import { BLOCK, GONE, type StringBlock } from "../abi/calls.ts"
import { parkPlacement, type Placement } from "../abi/placement.ts"
import { EAGAIN } from "../abi/wire.ts"
import { grow } from "../threads/shared-images.ts"
import type { Files } from "./files.ts"
import { Host, type HostOptions, type ProgramFile } from "./host.ts"
import { Condemned, type Kernel } from "./kernel/kernel.ts"
import { exited, Job, P, Signal, signaled } from "./kernel/layout.ts"
import { companionOf, forkInside, isPacked, type Synthesize } from "./compile.ts"
import { arenaOf, host, type Image, PAGE, pagesOf, type Program, rewind, type Snapshot } from "./program.ts"
import type { SystemImage } from "./system-image.ts"
import type { Task } from "./task.ts"
import { Turns } from "./turns.ts"
import { WakeListener } from "./wake-listener.ts"

const BREATH_CHECKPOINTS = 64
/** An idle Worker sleeps this long at first, and then twice as long each time. */
const FIRST_NAP_MS = 16
const LONGEST_NAP_MS = 1000
const NOT_FOUND = 127

/** A captured process that goes on in `image` when the program in front of it has ended. */
interface Behind {
  readonly image: Image
  readonly lender: Snapshot
}

export class ParkHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance = undefined
  private readonly behind: Behind[] = []
  private readonly sliceMs: number
  /** When the processes behind the running program move out. */
  private sliceEnd = 0
  private checkpoints = 0
  private turned = (): void => {}
  private readonly turns = new Turns(() => this.turned())

  constructor(kernel: Kernel, files: Files, image: SystemImage, options: HostOptions, private readonly synthesize: Synthesize) {
    super(kernel, files, image, options)
    this.sliceMs = options.sliceMs ?? 4
    this.placement = parkPlacement<Task>(this.calls, (p) => this.park(p))
  }

  /**
   * Take processes, run them, and sleep in between. The event loop turns only then, to let new modules in. Such a message
   * can come a little after the wake-up that announces it, so there is another turn soon.
   */
  async open(): Promise<never> {
    const { kernel } = this
    kernel.begin()
    let napMs = FIRST_NAP_MS
    for (;;) {
      const seen = kernel.workerWake
      const image = this.takeJob()
      if (image) {
        napMs = FIRST_NAP_MS
        kernel.setIdle(false)
        this.runAll(image)
        kernel.setIdle(true)
        continue
      }
      kernel.sleep(seen, napMs)
      napMs = kernel.workerWake === seen ? Math.min(napMs * 2, LONGEST_NAP_MS) : FIRST_NAP_MS
      if (kernel.nextJob() < 0) await this.turn()
    }
  }
  private turn(): Promise<void> {
    return new Promise((resolve) => {
      this.turned = resolve
      this.turns.ask()
    })
  }

  // Waiting

  protected isCrowded(): boolean {
    return false
  }
  protected comesFirst(): boolean {
    return false
  }
  protected missed(): void {
    this.kernel.demandWorker()
  }
  /** It takes a job only when it has nothing else. */
  protected get hasRunning(): boolean {
    return false
  }
  private hasOthers({ lenders }: Image): boolean {
    return this.behind.length + lenders.length > 0
  }
  /** It looks for them by itself. */
  protected askJobs(): void {}
  protected alone(image: Image): boolean {
    if (image.lenders.length > 0) this.moveOut(image)
    return image.lenders.length === 0
  }
  tick(p: Task): number {
    if (host.calling) return 0
    while (this.kernel.isStopped(p.slot)) {
      this.kernel.blockWhileStopped(p.slot)
      this.park(p)
    }
    if (this.calls.gone(p)) return GONE
    if (++this.checkpoints % BREATH_CHECKPOINTS === 0) this.kernel.breathe()
    if (p.threaded && this.kernel.mustHold(p.home)) this.waitToRun(p)
    if (this.hasOthers(p.image!) && performance.now() >= this.sliceEnd) this.moveOut(p.image!)
    return 0
  }
  private park(p: Task): void {
    if (!p.threaded) return this.pause(p)
    this.standStill(p)
    this.pause(p)
    this.waitToRun(p)
  }
  /** One of several threads goes on only when no other one copies their memory. */
  private waitToRun(p: Task): void {
    while (!this.mayRun(p)) this.pause(p)
  }
  private pause(p: Task): void {
    const { kernel } = this
    const seen = kernel.parkedAt
    this.counters.suspends++
    this.stopClock(p)
    for (;;) {
      const wake = kernel.workerWake
      if (this.hasOthers(p.image!)) this.moveOut(p.image!)
      const left = p.until - performance.now()
      if (!kernel.isStopped(p.slot) && (left <= 0 || kernel.proc(p.slot, P.Wake) !== seen)) break
      // One that is stopped sleeps on when its own wait is over.
      kernel.sleep(wake, left > 0 ? left : Infinity)
    }
    this.startClock(p)
    p.deadline = Infinity
  }
  /** Those behind the running program go on elsewhere. One for which there is no room now is asked again. */
  private moveOut(image: Image): void {
    this.sliceEnd = performance.now() + this.sliceMs
    image.lenders = this.stay(image)
    for (const { image: home, lender } of this.behind.splice(0)) {
      home.lenders.push(lender.shared ? this.detached(home, lender) : lender)
      home.lenders = this.stay(home)
      const last = home.lenders.pop()
      if (last) this.behind.push({ image: home, lender: last })
      else this.slots.give(home)
    }
  }
  private stay({ program, lenders }: Image): Snapshot[] {
    return lenders.filter((lender) => {
      if (!this.calls.gone(lender.proc)) return lender.shared || !this.sendCaptured(program, lender, true)
      this.bury(lender)
      return false
    })
  }

  // Programs

  protected startsElsewhere(program: Program): boolean {
    return program.id >= 0 && this.kernel.hasIdleWorker(program.id, Job.Exec)
  }
  protected await(_p: Task, program: Program, bytes: () => Uint8Array): number {
    this.loadNow(program, bytes())
    return 0
  }
  protected compileFor(p: Task, program: Program, file: ProgramFile): Image | undefined {
    let missing = this.bring(p, file)
    while (missing === BLOCK && !this.calls.gone(p)) {
      this.pause(p)
      missing = this.bring(p, file)
    }
    if (missing === 0) this.loadNow(program, file.bytes)
    return this.startCompiled(p, program)
  }
  /** Also a child that has no program yet: its parent is in the middle of a call. */
  protected override mustLeave(p: Task, program: Program): boolean {
    return !p.image || super.mustLeave(p, program)
  }
  protected awaitCompanion(_p: Task, program: Program): number {
    const source = this.sourceOf(program)
    try {
      this.madeCompanion(program, new WebAssembly.Module(forkInside(program.module!) ?? this.companionOf(source)), 0)
    } catch (error) {
      this.noCompanion(program, error)
    }
    return 0
  }
  private companionOf(source: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    if (isPacked(source)) throw new Error("a Worker whose programs park cannot fetch the module for its forks")
    return companionOf(source, this.synthesize)
  }
  protected dispatcher({ place: { seat } }: Image, dispatch: () => number): () => number {
    return () => {
      const { slot } = seat.proc
      this.kernel.critical(slot, 1)
      try {
        return dispatch()
      } finally {
        this.kernel.endDispatch(slot)
      }
    }
  }
  /** Never called: `runAll` runs everything. */
  protected enter(image: Image): void {
    this.runAll(image)
  }
  /** Run a process, and then whatever it leaves behind. */
  private runAll(first: Image): void {
    let image: Image | undefined = first
    while (image) {
      this.sliceEnd = performance.now() + this.sliceMs
      const error = this.runOne(image)
      image = error === undefined ? this.leave(image) : this.left(image, error)
    }
  }
  private runOne(image: Image): unknown {
    const p = image.place.seat.proc
    if (p.threaded) this.waitToRun(p)
    this.startClock(p)
    try {
      image.start()
      return undefined
    } catch (error) {
      return error
    }
  }
  /** It returned. What goes wrong in its own functions, which are asked now, ends only this program. */
  private leave(image: Image): Image | undefined {
    try {
      return this.left(image, undefined)
    } catch (error) {
      if (error instanceof Condemned) throw error
      return this.left(image, error)
    }
  }
  private left(image: Image, error: unknown): Image | undefined {
    if (error === undefined && this.captured(image)) {
      this.stopClock(image.place.seat.proc)
      if (this.kernel.hasThreads(image.place.seat.proc.slot)) this.forkApart(image)
      else this.lend(image)
      return image
    }
    this.outcome(image, error)
    const { p, lender } = this.vacate(image)
    if (lender) this.behind.push({ image, lender })
    const next = p.next && this.launch(p)
    return next ?? this.goOn()
  }
  /** One of several threads forks. The others stand still while their memory is copied, and the child begins in another Worker. */
  private forkApart(image: Image): void {
    const p = image.place.seat.proc
    const arena = arenaOf(image)
    const holding = this.holdOthers(p)
    while (!holding.next().done) this.pause(p)
    p.forkResult = this.calls.gone(p) ? -EAGAIN : this.sendCopy(image, p)
    this.kernel.releaseThreads(p.slot)
    rewind(image, arena, p.entry, this.entrance)
  }
  private sendCopy(image: Image, parent: Task): number {
    this.counters.forks++
    const slot = this.kernel.fork(parent.slot)
    if (slot < 0) return slot
    const child = this.child(parent, slot)
    if (this.fillMemoryOf(child, image) && this.sendWithMemory(image.program, child, arenaOf(image))) return child.pid
    this.kernel.releaseMemory(slot)
    child.over = signaled(Signal.KILL)
    this.kernel.forgetChild(slot)
    this.finish(child)
    return -EAGAIN
  }
  /** Give the child a shared memory of its own with all that its parent has in `from`. False when there is no room. */
  private fillMemoryOf(child: Task, from: Image): boolean {
    try {
      const { memory, size } = this.shared.memoryFor(from.program, child.home)
      const pages = pagesOf(from)
      grow(memory, pages)
      const bytes = new Uint8Array(memory.buffer)
      bytes.set(from.place.guest.bytes.subarray(0, pages * PAGE))
      // What a larger program before it had beyond that.
      bytes.fill(0, pages * PAGE, Math.max(pages, size.value) * PAGE)
      size.value = pages
      return true
    } catch (error) {
      if (error instanceof RangeError) return false
      throw error
    }
  }
  private goOn(): Image | undefined {
    for (let last = this.behind.pop(); last; last = this.behind.pop()) {
      const back = this.giveBack(last.image, last.lender)
      if (back) return back
    }
    return undefined
  }
  /** Its parent is in the middle of a call, so the child needs another Worker. */
  protected started(child: Task): void {
    const program = child.next!
    child.next = undefined
    if (this.startElsewhere(child, program)) return this.forgetTask(child)
    child.over = exited(NOT_FOUND)
    this.finish(child)
  }
}

/** The Worker outside: it starts programs in the others, and shows what they print. It runs none itself. */
export class DriverHost extends ParkHost {
  private readonly waiting = new Map<number, { readonly p: Task; readonly go: () => void }>()
  private readonly listener: WakeListener
  constructor(kernel: Kernel, files: Files, image: SystemImage, options: HostOptions, synthesize: Synthesize) {
    super(kernel, files, image, options, synthesize)
    this.listener = new WakeListener(kernel, () => this.look())
    kernel.onWake = (slot) => this.woken(slot)
  }
  async open(): Promise<never> {
    this.listener.open()
    return new Promise<never>(() => {})
  }
  wait(p: Task): Promise<void> {
    p.seen = this.kernel.parkedAt
    return new Promise((go) => {
      this.waiting.set(p.slot, { p, go })
      this.listener.lookSoon()
      if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.woken(p.slot)
    })
  }
  private woken(slot: number): void {
    const waiter = this.waiting.get(slot)
    this.waiting.delete(slot)
    waiter?.go()
  }
  private look(): void {
    if (!this.listener.changed()) return
    this.kernel.takeWoken((slot) => {
      const waiter = this.waiting.get(slot)
      if (waiter && this.kernel.proc(slot, P.Wake) !== waiter.p.seen) this.woken(slot)
    })
  }
  async startFirst(slot: number, path: string, argv: StringBlock, environ: StringBlock): Promise<void> {
    const program = await this.programAt(path)
    const p = this.adoptTask(slot)
    p.argv = argv
    p.environ = environ
    p.next = program
    this.kernel.prepareExec(slot)
    this.kernel.commands.runs(slot, path, argv.bytes)
    this.started(p)
  }
}
