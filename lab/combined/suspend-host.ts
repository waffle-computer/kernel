/**
 * Programs that share a Worker. One that has to wait suspends its stack (JSPI), and the Worker runs
 * another one, so any number of them can wait here.
 */
import { BLOCK, GONE, type StringBlock } from "../abi/calls.ts"
import { type Entrance, jspiEntrance, jspiPlacement, type Placement } from "../abi/placement.ts"
import type { Files } from "./files.ts"
import { Host, type HostOptions } from "./host.ts"
import { Condemned, type Kernel } from "./kernel/kernel.ts"
import { P, Signal, signaled } from "./kernel/layout.ts"
import { host, type Image, type Program, type Snapshot } from "./program.ts"
import type { SystemImage } from "./system-image.ts"
import type { Task } from "./task.ts"
import { WakeListener } from "./wake-listener.ts"

/** WebKit runs no timer in a Worker while port messages keep coming, so this often a turn goes through a timer. */
const TIMER_TURN_MS = 50
/** One checkpoint is 4,096 loop turns or calls of the program. */
const BREATH_CHECKPOINTS = 64
/** `setTimeout` fires at once for more. A longer wait looks at its deadline again after this time. */
const LONGEST_TIMER_MS = 2 ** 31 - 1

export class SuspendHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance: Entrance
  private readonly sliceMs: number
  private readonly lentSliceMs: number
  private readonly wakeSliceMs: number
  /** The program whose slice is running, and when it ends. */
  private current: Task | undefined
  private sliceEnd = 0
  /** The same once another Worker has woken somebody here. */
  private wakeEnd = 0
  /** Programs that wait for something in the tables, by slot. */
  private readonly waiting = new Map<number, Task>()
  /** Programs that go on after a turn of the event loop. */
  private readonly nextTurn: (() => void)[] = []
  /** How many of those gave way at the end of their slice. */
  private yielded = 0
  /** Programs that are running or could run. */
  private active = 0
  /** It will look whether there is time to put instances back. */
  private tidying = false
  private turnStart = performance.now()
  private timerTurn = performance.now()
  private readonly turns = new MessageChannel()
  private readonly listener: WakeListener
  private checkpoints = 0

  constructor(kernel: Kernel, files: Files, image: SystemImage, options: HostOptions) {
    super(kernel, files, image, options)
    this.sliceMs = options.sliceMs ?? 4
    this.lentSliceMs = options.lentSliceMs ?? 1
    this.wakeSliceMs = options.wakeSliceMs ?? 0.5
    this.entrance = jspiEntrance()
    this.placement = jspiPlacement<Task>(this.calls, (p) => this.wait(p), true, this.meteredCalls)
    this.calls.charge = this.placement.charge
    this.listener = new WakeListener(kernel, () => {
      this.turnStart = performance.now()
      this.look()
    })
    kernel.onWake = (slot) => this.woken(slot)
    this.turns.port1.onmessage = () => this.turn()
  }
  /** Take part: other Workers may give this one programs from now on. */
  open(): void {
    this.kernel.begin()
    this.listener.open()
  }
  stop(): void {
    this.listener.close()
    this.turns.port1.close()
  }

  // Turns

  private turn(): void {
    this.counters.turns++
    this.turnStart = performance.now()
    this.look()
    const due = this.nextTurn.splice(0)
    for (const resume of due) resume()
  }
  private later(resume: () => void): void {
    if (this.nextTurn.push(resume) > 1) return
    this.askTurn()
  }
  private askTurn(): void {
    if (this.options.askTurn) return this.options.askTurn(() => this.turn())
    if (performance.now() - this.timerTurn < TIMER_TURN_MS) return this.turns.port2.postMessage(0)
    setTimeout(() => {
      this.timerTurn = performance.now()
      this.turn()
    }, 0)
  }
  protected get crowded(): boolean {
    return this.yielded > 0
  }
  protected get hasRunning(): boolean {
    return this.active > 0
  }
  tick(p: Task): number {
    if (host.calling) return 0
    if (this.calls.gone(p)) return GONE
    if (++this.checkpoints % BREATH_CHECKPOINTS === 0) this.kernel.breathe()
    const time = performance.now()
    if (this.current !== p) {
      this.current = p
      this.sliceEnd = time + (p.image!.lenders.length > 0 ? this.lentSliceMs : this.sliceMs)
      this.wakeEnd = Math.min(this.sliceEnd, time + this.wakeSliceMs)
      return 0
    }
    if (time < (this.listener.called ? this.wakeEnd : this.sliceEnd)) return 0
    p.yielding = true
    return BLOCK
  }

  // Waiting

  wait(p: Task): Promise<void> {
    this.counters.suspends++
    this.current = undefined
    const seen = this.kernel.parkedAt
    const { image, yielding } = p
    // While its child waits, the parent can go on. It needs an instance of its own for that.
    if (image && image.lenders.length > 0) this.split(image, yielding)
    return new Promise((resolve) => {
      if (yielding) return this.giveWay(p, resolve)
      p.resume = resolve
      p.seen = seen
      if (!p.outside) this.suspended()
      this.waiting.set(p.slot, p)
      if (p.until !== Infinity) p.timer = setTimeout(() => this.wake(p), Math.min(LONGEST_TIMER_MS, Math.max(0, p.until - performance.now())))
      p.deadline = Infinity
      if (this.kernel.proc(p.slot, P.Wake) !== seen) this.wake(p)
      this.look()
    })
  }
  private giveWay(p: Task, resolve: () => void): void {
    p.yielding = false
    this.yielded++
    this.later(() => {
      this.yielded--
      resolve()
    })
  }
  private suspended(): void {
    if (--this.active > 0) return
    this.kernel.setIdle(true)
    this.listener.lookSoon()
    if (this.tidying) return
    this.tidying = true
    setTimeout(() => {
      this.tidying = false
      if (this.active === 0) this.slots.tidy()
    }, 0)
  }
  private resumed(): void {
    if (++this.active > 1) return
    this.kernel.setIdle(false)
    // Nothing ran here, so nobody was kept waiting and this turn has only begun.
    this.turnStart = performance.now()
    this.timerTurn = this.turnStart
  }
  private wake(p: Task): void {
    const { resume } = p
    if (!resume) return
    p.resume = undefined
    this.waiting.delete(p.slot)
    clearTimeout(p.timer)
    p.timer = undefined
    if (!p.outside) this.resumed()
    // Wake-ups run as microtasks, which would keep the page's messages out for as long as they last.
    if (performance.now() - this.turnStart > this.sliceMs) this.later(resume)
    else resume()
  }
  private woken(slot: number): void {
    const p = this.waiting.get(slot)
    if (p) this.wake(p)
  }

  /** Look whether other Workers have woken a program that waits here, or sent one. */
  private look(): void {
    if (!this.listener.changed()) return
    this.kernel.helpStarving()
    for (const p of Array.from(this.waiting.values())) if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.wake(p)
    this.takeJobs()
  }
  private takeJobs(): void {
    for (let image = this.takeJob(); image; image = this.takeJob()) {
      this.resumed()
      this.enter(image)
    }
  }
  protected await(p: Task, program: Program, bytes: () => Uint8Array): number {
    program.waiting.push(p.slot)
    this.load(program, bytes())
    return this.kernel.blockUntil(p.slot)
  }

  // Programs

  protected dispatcher({ place: { seat } }: Image, dispatch: () => number): () => Promise<number> {
    const enter = this.entrance.dispatch(dispatch)
    return async () => {
      const { proc } = seat
      proc.handlers++
      this.kernel.critical(proc.slot, 1)
      try {
        return await enter()
      } finally {
        this.kernel.endDispatch(proc.slot)
        proc.handlers--
      }
    }
  }
  async startFirst(slot: number, path: string, argv: StringBlock, environ: StringBlock): Promise<void> {
    const program = await this.programAt(path)
    const p = this.adoptTask(slot)
    p.argv = argv
    p.environ = environ
    p.next = program
    this.kernel.prepareExec(slot)
    this.turnStart = performance.now()
    this.started(p)
  }
  protected enter(first: Image): void {
    let image: Image | undefined = first
    while (image) {
      if (performance.now() - this.turnStart > this.sliceMs) {
        const next = image
        // Commands that never wait would otherwise keep messages and timers out for as long as they last.
        return this.later(() => this.enter(next))
      }
      image = this.run(image)
    }
  }
  /** Run one instance until it leaves or suspends. Answers what to run next here. */
  private run(image: Image): Image | undefined {
    return this.only(image, () => this.begin(image))
  }
  /** What goes wrong in the program's own functions, whenever they are called, ends only this program. */
  private only(image: Image, step: () => Image | undefined): Image | undefined {
    try {
      return step()
    } catch (error) {
      if (error instanceof Condemned) throw error
      return this.left(image, error)
    }
  }
  private begin(image: Image): Image | undefined {
    const done = image.start() as Promise<unknown>
    const p = image.place.seat.proc
    // It ended, called `exec` or forked without ever waiting, so its stack is gone already.
    if (p.handlers === 0 && (p.over !== undefined || p.next || p.moved || this.captured(image))) {
      done.catch(() => {})
      return this.left(image, undefined)
    }
    done.then(
      () => this.go(this.only(image, () => this.left(image, undefined))),
      (error: unknown) => this.go(this.left(image, error)),
    )
    return undefined
  }
  private go(image: Image | undefined): void {
    if (image) this.enter(image)
  }
  private left(image: Image, error: unknown): Image | undefined {
    if (error === undefined && this.captured(image)) {
      this.lend(image)
      return image
    }
    this.outcome(image, error)
    const { p, lender } = this.vacate(image)
    if (lender) this.resumed()
    // What it became runs first, on a stack of its own, and its parent goes on when that waits or ends.
    const next = p.next && this.launch(p)
    if (next) this.enter(next)
    else this.suspended()
    const back = this.giveBack(image, lender)
    if (lender && !back) this.suspended()
    return back
  }
  protected started(child: Task): void {
    const image = this.launch(child)
    if (!image) return
    this.resumed()
    this.enter(image)
  }

  /** The borrowing child has to wait, or has run long, so its parent moves to an instance of its own. */
  private split(image: Image, childGoesOn: boolean): void {
    const lenders = this.free(image)
    const lender = this.nextLender(lenders)
    if (!lender) return
    this.counters.splits++
    // The child keeps computing: the parent does not have to share a Worker with it.
    if (childGoesOn && lenders.length === 0 && this.sendCaptured(image.program, lender, false)) return
    queueMicrotask(() => this.moveIn(image.program, lenders.concat(lender)))
  }
  /** The last of `lenders` that lives gets an instance, and the others wait behind it. One for which there is no room ends. */
  private moveIn(program: Program, lenders: Snapshot[]): void {
    for (let lender = this.nextLender(lenders); lender; lender = this.nextLender(lenders)) {
      const home = this.second(program, lender.pages)
      if (home) return this.goHome(home, lenders, lender)
      lender.proc.over = signaled(Signal.KILL)
      this.bury(lender)
    }
  }
  private goHome(home: Image, lenders: Snapshot[], first: Snapshot): void {
    home.lenders = lenders
    this.resumed()
    const back = this.giveBack(home, first)
    if (back) this.enter(back)
    else this.suspended()
  }
}
