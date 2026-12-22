/**
 * Programs in an engine without JSPI. A program that waits puts its whole Worker to sleep. So one Worker runs
 * one program at a time, and a shell that waits behind its command moves to another Worker when the command
 * has to wait or runs long. Everything else, the tables included, is as in `suspend-host.ts`.
 */
import { GONE, type StringBlock } from "../abi/calls.ts"
import { parkPlacement, type Placement } from "../abi/placement.ts"
import type { Files } from "./files.ts"
import { Host, type HostOptions } from "./host.ts"
import { Condemned, type Kernel } from "./kernel/kernel.ts"
import { exited, P } from "./kernel/layout.ts"
import { compileNow, type ToolsHere } from "./compile.ts"
import { heldBy, host, type Image, type Program, type Snapshot, whole } from "./program.ts"
import type { SystemImage } from "./system-image.ts"
import type { Task } from "./task.ts"
import { WakeListener } from "./wake-listener.ts"

/** Longest sleep without a break. WebKit can hang for good when Workers sleep on and another makes an instance. */
const NAP_MS = 50
const BREATH_CHECKPOINTS = 64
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
  private readonly turns = new MessageChannel()

  constructor(kernel: Kernel, files: Files, image: SystemImage, options: HostOptions, private readonly tools: ToolsHere) {
    super(kernel, files, image, options)
    this.sliceMs = options.sliceMs ?? 4
    this.placement = parkPlacement<Task>(this.calls, (p) => this.park(p))
  }

  /** Take processes, run them, and sleep in between. The event loop turns only then, to let new modules in. */
  async open(): Promise<never> {
    const { kernel } = this
    kernel.begin()
    for (;;) {
      const seen = kernel.workerWake
      const image = this.takeJob()
      if (image) {
        kernel.setIdle(false)
        this.runAll(image)
        kernel.setIdle(true)
        continue
      }
      kernel.sleep(seen, NAP_MS)
      kernel.breathe()
      if (kernel.nextJob() < 0) await this.turn()
    }
  }
  private turn(): Promise<void> {
    return new Promise((resolve) => {
      this.turns.port1.onmessage = () => resolve()
      this.turns.port2.postMessage(0)
    })
  }

  // Waiting

  protected get crowded(): boolean {
    return false
  }
  /** It takes a job only when it has nothing else. */
  protected get hasRunning(): boolean {
    return false
  }
  private hasOthers({ lenders }: Image): boolean {
    return this.behind.length + lenders.length > 0
  }
  tick(p: Task): number {
    if (host.calling) return 0
    if (this.calls.gone(p)) return GONE
    if (++this.checkpoints % BREATH_CHECKPOINTS === 0) this.kernel.breathe()
    if (this.hasOthers(p.image!) && performance.now() >= this.sliceEnd) this.moveOut(p.image!)
    return 0
  }
  private park(p: Task): void {
    const { kernel } = this
    const seen = kernel.parkedAt
    this.counters.suspends++
    for (;;) {
      const wake = kernel.workerWake
      if (this.hasOthers(p.image!)) this.moveOut(p.image!)
      const left = p.until - performance.now()
      if (left <= 0 || kernel.proc(p.slot, P.Wake) !== seen) break
      kernel.sleep(wake, Math.min(left, NAP_MS))
      kernel.breathe()
    }
    p.deadline = Infinity
  }
  /** Those behind the running program go on elsewhere. One for which there is no room now is asked again. */
  private moveOut(image: Image): void {
    this.sliceEnd = performance.now() + this.sliceMs
    image.lenders = this.stay(image)
    for (const { image: home, lender } of this.behind.splice(0)) {
      home.lenders.push(lender.shared ? this.whole(home, lender) : lender)
      home.lenders = this.stay(home)
      const last = home.lenders.pop()
      if (last) this.behind.push({ image: home, lender: last })
      else this.slots.give(home)
    }
  }
  private whole(home: Image, lender: Snapshot): Snapshot {
    const all = whole(home, lender)
    this.kernel.countMemory(heldBy(all) - heldBy(lender))
    return all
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
    return program.id >= 0 && this.kernel.hasIdleWorker(program.id)
  }
  protected await(_p: Task, program: Program, bytes: () => Uint8Array): number {
    this.loadNow(program, bytes())
    return 0
  }
  private loadNow(program: Program, bytes: Uint8Array): void {
    try {
      this.compiled(program, compileNow(program.id, bytes.slice(), this.tools, this.options.checked))
    } catch (error) {
      this.options.diagnostic?.(`cannot compile ${program.name}: ${String(error)}\n`)
      program.failed = true
    }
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
      this.lend(image)
      return image
    }
    this.outcome(image, error)
    const { p, lender } = this.vacate(image)
    if (lender) this.behind.push({ image, lender })
    const next = p.next && this.launch(p)
    return next ?? this.goOn()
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
    if (this.send(child, program, true)) return this.forgetTask(child)
    child.over = exited(NOT_FOUND)
    this.finish(child)
  }
}

/** The Worker outside: it starts programs in the others, and shows what they print. It runs none itself. */
export class DriverHost extends ParkHost {
  private readonly waiting = new Map<number, { readonly p: Task; readonly go: () => void }>()
  private readonly listener: WakeListener
  constructor(kernel: Kernel, files: Files, image: SystemImage, options: HostOptions, tools: ToolsHere) {
    super(kernel, files, image, options, tools)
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
    for (const { p } of Array.from(this.waiting.values())) if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.woken(p.slot)
  }
  async startFirst(slot: number, path: string, argv: StringBlock, environ: StringBlock): Promise<void> {
    const program = await this.programAt(path)
    const p = this.adoptTask(slot)
    p.argv = argv
    p.environ = environ
    p.next = program
    this.kernel.prepareExec(slot)
    this.started(p)
  }
}
