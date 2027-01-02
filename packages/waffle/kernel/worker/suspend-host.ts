/**
 * Programs that share a Worker. One that has to wait suspends its stack (JSPI), and the Worker runs
 * another one, so any number of them can wait here.
 */
import { deadlineOf, ForRoom, type Task, type ThreadEntry } from "./task/task.ts"
import { BLOCK, GONE } from "../abi/calls.ts"
import { EAGAIN, ENOMEM } from "../abi/wire.ts"
import type { StartedAs } from "./start-request.ts"
import {
  type Entrance,
  Jspi,
  jspiEntrance,
  jspiPlacement,
  type Placement,
} from "../abi/placement.ts"
import { alarmOf } from "../tables/alarms.ts"
import type { Binding } from "./task/binding.ts"
import { G, HOME, Job, MAIN_THREAD, NONE, P, Signal, signaled } from "../tables/layout.ts"
import { Unfinished } from "./task/unfinished.ts"
import { copyGlobals, endSaving, goOnInHandler, modeOf } from "./handler-fork.ts"
import { Host, mapOf, resumeJob } from "./host.ts"
import { host } from "./task/host-calls.ts"
import type { Waiting } from "./instances/memory-budget.ts"
import { type HostOptions, Spread } from "./options.ts"
import type { ProgramFile } from "./program-file.ts"
import { arenaOf, type Image, Mode, type Program, rewind, type Snapshot } from "./program.ts"
import { LEAVE } from "../abi/trap.ts"
import type { SystemImage } from "../late/system-image.ts"
import { FOREIGN } from "../late/vouched.ts"
import { Turns } from "./turns.ts"
import { WakeListener } from "./wake-listener.ts"

/** WebKit runs no timer in a Worker while port messages keep coming, so this often a turn goes through a timer. */
const TIMER_TURN_MS = 50
const ALL_SIGNALS = -1
/** One checkpoint is 4,096 loop turns or calls of the program. */
const BREATH_CHECKPOINTS = 64
const BREATH_BYTES = 1024
/** `setTimeout` fires at once for more. A longer wait looks at its deadline again after this time. */
const LONGEST_TIMER_MS = 2 ** 31 - 1
/** Programs up to this size are compiled while their Worker waits. */
const AT_ONCE_BYTES = 256 * 1024
/** Each takes 60 bytes or more in every engine, so these are 16 KB. */
const FRAMES_AHEAD = 256
/** Throws at once when the stack is nearly full, and not in the middle of what follows. */
const tryStack = (frames: number): number => (frames === 0 ? 0 : tryStack(frames - 1) + 1)
/**
 * A program that begins to wait starts the next one on its own stack, and that one may do the same. Firefox had no stack left after
 * about 120 of them. When this many lie on each other, the last one starts the others one after the other, and a microtask takes
 * what is left.
 */
export const MOST_ON_TOP = 16

/** How many slices one turn of the event loop has room for. After that a program that begins is turned away. */
const MOST_SLICES = 4
/**
 * What one that gave way passes the next time. The call in which it did asks once more before the program itself goes on, and
 * others may run in between.
 */
const OWED_CHECKPOINTS = 2
/** How often a program that has unwound already asks for the copies that it needs. It can do nothing but end after that. */
const COPY_TRIES = 5
/** Its first pause between two tries. Each one after that is twice as long. */
const COPY_RETRY_MS = 250

export class SuspendHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance: Entrance
  private readonly sliceMs: number
  private readonly sharedSliceMs: number
  private readonly lentSliceMs: number
  private readonly wakeSliceMs: number
  /** The program whose slice is running, and when it ends. */
  private current: Task | undefined
  private sliceEnd = 0
  /** When it ends if it computes and somebody else could go on, and from when on a sleeping program could. */
  private sharedEnd = 0
  private dueAt = Infinity
  /** The same once another Worker has woken somebody here. */
  private wakeEnd = 0
  /** Programs that wait for something in the tables, by slot. */
  private readonly waiting = new Map<number, Task>()
  /** Programs that go on after a turn of the event loop. */
  private readonly nextTurn: (() => void)[] = []
  /** The same for those that have used up a slice, the one that has waited longest first, and whether they let the others go first the last time. */
  private readonly nextSlice: (() => void)[] = []
  private heldBack = false
  /** The same for those that have waited for something or have just begun, and found no time left. */
  private readonly turnedAway: (() => void)[] = []
  /** So many slices of this turn are for some who gave way, and have not begun yet. */
  private reserved = 0
  /** A turn for them is on its way. */
  private isTurnComing = false
  /** Programs that have used up a slice, and have neither waited nor left their instance since. */
  private readonly computing = new Set<Task>()
  /** Since when a program computes in the background beside one that may start others. */
  private needSince = Infinity
  /** Programs that are running or could run. */
  private active = 0
  /** When the last one of them began to wait, and whether a timer looks at that. */
  private idleSince = 0
  private isStopped = false
  private restTimer: ReturnType<typeof setTimeout> | undefined
  /** It will look whether there is time to put instances back. */
  private tidying = false
  private turnStart = performance.now()
  /** When a program here has stopped last. */
  private stoppedAt = 0
  /** A program follows one that has just ended. */
  private inSameTurn = false
  /** How many programs that begin to wait are looking for others at this moment, each on the stack of the one before. */
  private onTop = 0
  private timerTurn = performance.now()
  private readonly turns = new Turns(() => this.turn())
  private readonly listener: WakeListener
  /** How many Workers had ended when this one last looked at what they have left in the queue. */
  private deathsSeen = 0
  private checkpoints = 0
  protected breath: ArrayBuffer | undefined

  constructor(binding: Binding, image: SystemImage, options: HostOptions) {
    super(binding, image, options)
    const { kernel } = binding
    this.sliceMs = options.sliceMs ?? 4
    this.sharedSliceMs = options.sharedSliceMs ?? 1
    this.lentSliceMs = options.lentSliceMs ?? 1
    this.wakeSliceMs = options.wakeSliceMs ?? 0.5
    this.entrance = jspiEntrance()
    this.placement = jspiPlacement<Task>(this.calls, (p) => this.sleeps(p), this.meteredCalls)
    this.calls.charge = this.placement.charge
    this.listener = new WakeListener(kernel, () => {
      this.beginTime()
      this.holding(() => this.look())
    })
    kernel.onWake = (slot) => this.woken(slot)
  }
  private sleeps(p: Task): Promise<void> {
    return this.outside(p, (sleeper) => this.wait(sleeper))
  }
  /** `work` of a call of `p`, whose program is out of its shared mappings meanwhile. It is left out when `p` is ended before. */
  private outside(p: Task, work: (p: Task) => Promise<void>): Promise<void> {
    const entry = p.image?.place.entry
    if (!entry) return work(p)
    const sleep = (sleeper: Task): Promise<void> => this.wait(sleeper)
    const isOver = (sleeper: Task): boolean => this.calls.gone(sleeper)
    return entry.outside(p, work, { sleep, isOver })
  }
  /** Take part: other Workers may give this one programs from now on. */
  open(): void {
    this.kernel.begin()
    this.kernel.addModule(FOREIGN, Job.Thread)
    this.listener.open()
    // Whoever this Worker was started for waits in the queue.
    this.look()
  }
  stop(): void {
    this.isStopped = true
    this.listener.close()
    this.turns.close()
    clearTimeout(this.restTimer)
    this.stopObserving(this.kernel.mutex.isRetired)
  }

  override describe(): string {
    return `${super.describe()}\n${this.active} active, ${this.computing.size} compute, ${this.inLine} wait for a turn, ${this.waiting.size} for the tables`
  }

  // Turns

  private get inLine(): number {
    return this.turnedAway.length + this.nextTurn.length + this.nextSlice.length
  }
  /**
   * What fails in `step` is the fault of no program. The page hears of it, and those who wait for a turn still get one. Only a
   * Worker that was told to stop does nothing more.
   */
  private holding(step: () => void): void {
    try {
      step()
    } catch (error) {
      if (this.kernel.mutex.isRetired) this.stop()
      else if (this.inLine > 0) this.askTurn()
      throw error
    }
  }
  private turn(): void {
    this.holding(() => {
      try {
        this.lookAround()
      } finally {
        this.isTurnComing = false
      }
      this.goOnAll()
    })
  }
  /** The page has had its turn, so programs may run for a while again. */
  private beginTime(): void {
    this.turnStart = performance.now()
    this.reserved = 0
  }
  private lookAround(): void {
    this.counters.turns++
    this.beginTime()
    if (this.turnStart >= this.dueAt) this.wakeDue(this.turnStart)
    this.look()
    if (this.kernel.queued > 0) this.lookAtQueue()
    if (this.computing.size > 0) this.sayNeed()
  }
  private goOnAll(): void {
    const { nextSlice, nextTurn, turnedAway } = this
    // Whoever has used up a slice runs when the others wait or have used up theirs, but steps back only once.
    this.heldBack = !this.heldBack && nextSlice.length > 0 && this.active > this.computing.size
    const slices = this.heldBack ? 0 : Math.min(nextSlice.length, MOST_SLICES)
    const others = Math.min(turnedAway.length, MOST_SLICES - slices)
    this.reserved = slices + others
    const turns = nextTurn.length
    if (slices < nextSlice.length || others < turnedAway.length) this.askTurn()
    // Each leaves its list just before it goes on. If one fails, the others are still there for the next turn.
    for (let i = 0; i < others; i++) turnedAway.shift()!()
    for (let i = 0; i < turns; i++) nextTurn.shift()!()
    for (let i = 0; i < slices; i++) nextSlice.shift()!()
  }
  /** Their timers come late or, in WebKit, not at all while turns follow each other. */
  private wakeDue(time: number): void {
    for (const p of this.waiting.values()) if (p.goesOnAt <= time) this.wake(p)
  }
  /**
   * This may run on a program's stack, which can be full at any call. So ask first: a turn with nothing to do does no
   * harm, and an entry for which no turn comes would keep everybody waiting.
   */
  private later(resume: () => void, list = this.nextTurn): void {
    this.askTurn()
    list.push(resume)
  }
  private askTurn(): void {
    if (this.isTurnComing) return
    if (this.options.askTurn) this.options.askTurn(() => this.turn())
    else if (performance.now() - this.timerTurn < TIMER_TURN_MS) this.turns.ask()
    else
      setTimeout(() => {
        this.timerTurn = performance.now()
        this.turn()
      }, 0)
    this.isTurnComing = true
  }
  protected isCrowded(p: Task): boolean {
    return this.computing.size > Number(this.computing.has(p))
  }
  protected comesFirst(p: Task): boolean {
    const { kernel } = this
    return (
      !kernel.isBackground(p.slot) &&
      Array.from(this.computing).every((other) => other === p || kernel.isBackground(other.slot))
    )
  }
  private stopsComputing(p: Task): void {
    if (this.computing.delete(p) && this.computing.size === 0) this.sayNeed()
    this.letParentGoOn(p)
  }
  /**
   * Whether `p` has used up its first turn, or is about to, and may well be through in the next one: a collection of
   * garbage, a compiler or a busy computer can take a turn away from a short command. If its parent went on at once, it
   * would find a program that computes here, and send all that it starts next to other Workers. A job in the background
   * is there to run beside its parent.
   */
  private mayBeThrough(p: Task): boolean {
    return this.spread !== Spread.NONE && !this.kernel.isBackground(p.slot)
  }
  private letParentGoOn(p: Task): void {
    const { heldParent } = p
    if (!heldParent) return
    p.heldParent = undefined
    this.resumed()
    // Not on the stack of `p`.
    queueMicrotask(heldParent)
  }
  /** While a program computes here in the background, what is started next should find a Worker with nothing to do. */
  private sayNeed(): void {
    const { kernel } = this
    const isBusy =
      this.spread !== Spread.NONE &&
      Array.from(this.computing).some(({ slot }) => kernel.isBackground(slot))
    const needs =
      isBusy && Array.from(this.tasks.values()).some((task) => this.mayStartOthers(task))
    this.needSince = needs ? Math.min(this.needSince, performance.now()) : Infinity
    // A shell that is about to wait for its job needs nothing, and one that was just forked is not in the background yet.
    const isNeeded = performance.now() - this.needSince >= this.sliceMs
    if (isNeeded === kernel.needsSpare) return
    kernel.needsSpare = isNeeded
    if (isNeeded && kernel.room > 0 && kernel.spareWorkers < 0) kernel.demandWorker()
  }
  /** Not when it waits for a child or, as the `wait` of `dash` does, for a signal. */
  private mayStartOthers({ outside, forChild, slot }: Task): boolean {
    return (
      !outside &&
      !forChild &&
      this.kernel.proc(slot, P.Suspended) === 0 &&
      !this.kernel.isBackground(slot)
    )
  }
  /** A turn is on its way when somebody computes here, and it looks after the queue. */
  protected missed(): void {}
  protected get hasRunning(): boolean {
    return this.active > 0
  }
  tick(p: Task): number {
    if (host.calling) return 0
    if (this.kernel.isStopped(p.slot)) return this.kernel.blockWhileStopped(p.slot)
    if (this.calls.gone(p)) return GONE
    // A call that is over may ask twice before it waits, and has to hear the same.
    if (p.yielding) return BLOCK
    if (p.threaded) p.alarm = alarmOf(this.kernel, p.slot)
    // For a program that computes: at a small allocation JavaScriptCore stops for a collection that waits for this Worker.
    if (++this.checkpoints % BREATH_CHECKPOINTS === 0) this.breath = new ArrayBuffer(BREATH_BYTES)
    const time = performance.now()
    if (this.current !== p) {
      // Signal handlers that end at once can let two programs take turns in microtasks, and each would begin a new slice for ever.
      const hasTime = time - this.turnStart < (MOST_SLICES - this.reserved) * this.sliceMs
      if (!hasTime && p.owed === 0) return this.giveTurn(p)
      if (p.owed === OWED_CHECKPOINTS && this.reserved > 0) this.reserved--
      p.owed = Math.max(0, p.owed - 1)
      this.beginTurn(p, time)
      return 0
    }
    if (p.threaded && this.kernel.mustHold(p.home)) return this.giveTurn(p)
    if (time < this.turnEnd(p, time)) return 0
    return this.giveTurn(p)
  }
  private beginTurn(p: Task, time: number): void {
    this.current = p
    this.sliceEnd = time + (p.image!.lenders.length > 0 ? this.lentSliceMs : this.sliceMs)
    this.wakeEnd = Math.min(this.sliceEnd, time + this.wakeSliceMs)
    this.sharedEnd = Math.min(this.sliceEnd, time + this.sharedSliceMs)
    this.dueAt = Infinity
    for (const { goesOnAt } of this.waiting.values()) this.dueAt = Math.min(this.dueAt, goesOnAt)
  }
  /**
   * Only a program that has used up a turn gets shorter ones while others wait here, because each stop costs it a part of its
   * cache. Several that compute share the Worker in long turns for the same reason.
   */
  private turnEnd(p: Task, time: number): number {
    if (this.listener.called) return this.wakeEnd
    const isAwaited = time >= this.dueAt || this.active > this.computing.size
    return isAwaited && this.computing.has(p) ? this.sharedEnd : this.sliceEnd
  }
  private giveTurn(p: Task): number {
    p.yielding = true
    return BLOCK
  }

  // Waiting

  wait(p: Task): Promise<void> {
    // A driver runs no program. Its first wait can come before any program has stopped its clock.
    if (!p.outside) this.stopClock(p)
    return p.threaded ? this.stand(p) : this.pause(p)
  }
  /** The same for one of several threads. It goes on only when no other one copies their memory. */
  private async stand(p: Task): Promise<void> {
    await this.pause(p)
    while (!this.mayRun(p)) await this.pause(p)
  }
  private pause(p: Task): Promise<void> {
    this.counters.suspends++
    const hadSlice = this.current === p
    this.current = undefined
    const seen = this.kernel.parkedAt
    const { image, yielding, needsRoom } = p
    p.needsRoom = ForRoom.NO
    // While its child waits, the parent can go on. It needs an instance of its own for that.
    const isFirstTurn = yielding && !this.computing.has(p) && this.mayBeThrough(p)
    const waitsAlone = needsRoom === ForRoom.NO || !this.waitTogether(image, needsRoom)
    if (image && image.lenders.length > 0 && !isFirstTurn && waitsAlone) {
      tryStack(FRAMES_AHEAD)
      this.split(image, yielding)
    }
    return new Promise((resolve) => {
      // One that waits only for its turn still runs, unless it looks before it goes on, as one of several threads does.
      if (!yielding || p.threaded) this.standStill(p)
      if (yielding) return this.giveWay(p, hadSlice, resolve)
      p.owed = 0
      this.stopsComputing(p)
      p.resume = resolve
      p.seen = seen
      this.kernel.changes.fallsAsleep(p.slot, seen)
      // The thread that saw to it may have left since.
      if (p.threaded) p.alarm = alarmOf(this.kernel, p.slot)
      if (!p.outside) this.suspended(p)
      this.waiting.set(p.slot, p)
      // A timer drops the part of a millisecond. The program would find itself too early, and Chromium lets the timer after that take 4 ms.
      if (deadlineOf(p) !== Infinity)
        p.timer = setTimeout(
          () => this.wake(p),
          Math.min(LONGEST_TIMER_MS, Math.max(0, Math.ceil(deadlineOf(p) - performance.now()))),
        )
      p.goesOnAt = deadlineOf(p)
      p.deadline = Infinity
      if (this.kernel.proc(p.slot, P.Wake) !== seen) this.wake(p)
      this.lookOnTop()
    })
  }
  /** What this may start and wake runs on the rest of the stack of a program that begins to wait. */
  private lookOnTop(): void {
    const isNeeded = this.listener.called || this.kernel.queued > 0
    if (isNeeded) tryStack(FRAMES_AHEAD)
    if (isNeeded && this.onTop >= MOST_ON_TOP)
      return queueMicrotask(() => this.holding(() => this.lookInSameTurn()))
    this.onTop++
    try {
      this.look()
    } finally {
      this.onTop--
    }
  }
  /**
   * Whether the parents that lent `image` wait as well when its program needs room. They would need room themselves, and end
   * without it. But nobody may hold them by asking again and again, so they do that for one call only.
   */
  private waitTogether(image: Image | undefined, needsRoom: ForRoom): boolean {
    if (!image) return false
    const parents = image.lenders.map(({ proc }) => proc)
    if (needsRoom === ForRoom.BEGINS) for (const parent of parents) parent.waitsBelow++
    return parents.every(({ waitsBelow }) => waitsBelow <= 1)
  }
  /** Its stack was full in the middle of `pause`. It ends, so it will not wait any more. */
  private comeBack(p: Task): void {
    this.waiting.delete(p.slot)
    clearTimeout(p.timer)
    p.timer = undefined
    p.resume = undefined
    this.resumed(p)
  }
  private giveWay(p: Task, hadSlice: boolean, resolve: () => void): void {
    p.yielding = false
    p.owed = OWED_CHECKPOINTS
    const goOn = (): void => {
      this.startClock(p)
      resolve()
    }
    if (!hadSlice) return this.later(goOn, this.computing.has(p) ? this.nextSlice : this.turnedAway)
    // It has used up a second one.
    if (this.computing.has(p)) this.letParentGoOn(p)
    this.computing.add(p)
    this.later(goOn, this.nextSlice)
  }
  /** Several are told to go on at the same moment, but only one runs at a time. So none has run before the last one stopped. */
  protected override stopClock(p: Task): void {
    p.since = Math.max(p.since, this.stoppedAt)
    super.stopClock(p)
    this.stoppedAt = p.since
  }
  /** One less can run here. Nothing can fail between the first two lines, so a full stack does not leave the count wrong. */
  private suspended(p?: Task): void {
    this.active--
    if (p) p.isAway = true
    this.kernel.changes.setActive(this.active)
    if (this.active > 0) return
    this.kernel.changes.setIdle(true)
    this.listener.lookSoon()
    // Whoever waits looks at the queue by itself. After one that has ended, nobody would until the next timer.
    if (!p && this.kernel.queued > 0) this.takeNext()
    this.idleSince = performance.now()
    if (this.tidying) return
    this.tidying = true
    setTimeout(() => {
      this.tidying = false
      if (this.active === 0) this.slots.tidy()
    }, 0)
  }
  protected askJobs(): void {
    if (this.active === 0 && this.kernel.queued > 0) this.later(() => this.look())
  }
  /**
   * Take one from the queue without a turn of the event loop, which takes longer than a small program does. All that follow each
   * other like this share one slice, because messages and timers get no turn before it is over, see `enter`.
   */
  private takeNext(): void {
    queueMicrotask(() => {
      if (this.active === 0) this.lookInSameTurn()
    })
  }
  private lookInSameTurn(): void {
    this.inSameTurn = true
    try {
      this.look()
    } finally {
      this.inSameTurn = false
    }
  }
  /**
   * One timer for all pauses: a script makes thousands of them, and nearly all are short. It is always on its way while a program
   * runs here, and until the Worker has rested after that and keeps nothing back.
   */
  private restLater(ms: number): void {
    if (this.restTimer !== undefined || this.isStopped) return
    this.restTimer = setTimeout(() => {
      this.restTimer = undefined
      this.slots.ease()
      if (this.active > 0) return this.restLater(this.slots.restMs)
      const left = this.idleSince + this.slots.restMs - performance.now()
      if (left > 0) this.restLater(left)
      else if (this.slots.rest()) this.restLater(this.slots.restMs)
    }, ms)
  }
  /** One more runs here. The tables hear of it first, so when a full stack cuts that off, it can begin again. */
  private resumed(p?: Task): void {
    const isFirst = this.active === 0
    if (isFirst) this.restLater(this.slots.restMs)
    this.kernel.changes.setActive(this.active + 1)
    if (isFirst) this.kernel.changes.setIdle(false)
    this.active++
    if (p) p.isAway = false
    if (!isFirst || this.inSameTurn) return
    // Nothing ran here, so nobody was kept waiting and this turn has only begun.
    this.beginTime()
    this.timerTurn = this.turnStart
  }
  private wake(p: Task): void {
    const { resume } = p
    if (!resume) return
    p.seen = this.kernel.proc(p.slot, P.Wake)
    if (this.kernel.isStopped(p.slot)) {
      // What it waited for can wait until it goes on. That is another wake-up, so nobody has to make room for it before.
      p.goesOnAt = Infinity
      return
    }
    this.kernel.changes.setRunning(p.slot, true)
    // Another Worker stopped it just now, and may have seen that it runs.
    if (this.kernel.isStopped(p.slot)) return this.staysStopped(p)
    this.startClock(p)
    if (p.isAway) this.resumed(p)
    // Wake-ups run as microtasks, which would keep the page's messages out for as long as they last.
    if (performance.now() - this.turnStart > this.sliceMs) this.later(resume)
    else resume()
    // Whoever woke it may be a program whose stack is full. The kernel wakes `p` again when that program ends, so it waits until here.
    p.resume = undefined
    p.forChild = false
    this.waiting.delete(p.slot)
    clearTimeout(p.timer)
    p.timer = undefined
  }
  private staysStopped(p: Task): void {
    this.kernel.changes.setRunning(p.slot, false)
    // The kernel may be waking a list of programs at this moment. Another change of the tables would begin that list again.
    queueMicrotask(() => this.tellStill(p))
  }
  /** This Worker has woken a process of its own, or given itself a job. */
  private woken(slot: number): void {
    this.calls.atOnce.get(slot)?.()
    const p = this.waiting.get(slot)
    if (p) this.wake(p)
    else if (this.kernel.proc(slot, P.Job) !== Job.None) this.later(() => this.takeJobs())
  }

  /** Look whether other Workers have woken a program that waits here, or sent one. With nothing to do here, also take one that waits for a Worker. */
  private look(): void {
    const isCalled = this.listener.changed()
    if (isCalled) {
      this.kernel.helpStarving()
      this.kernel.takeWoken((slot) => {
        const p = this.waiting.get(slot)
        if (p && this.kernel.proc(slot, P.Wake) !== p.seen) this.wake(p)
      })
    }
    const deaths = Atomics.load(this.kernel.words, G.Deaths)
    if (deaths !== this.deathsSeen) {
      this.inheritQueue()
      this.deathsSeen = deaths
    }
    if (isCalled || (this.active === 0 && this.kernel.queued > 0)) this.takeJobs()
  }
  private takeJobs(): void {
    for (
      let image = this.takeJob(this.active === 0);
      image;
      image = this.takeJob(this.active === 0)
    )
      this.begin(image)
  }
  protected begin(image: Image): void {
    this.resumed()
    this.enter(image)
  }
  /**
   * Processes wait for a Worker while this one computes. The page is asked for another one only after a whole slice,
   * because what runs here may well end or wait before that, and then this Worker takes them itself.
   */
  private lookAtQueue(): void {
    const { kernel } = this
    if (kernel.room > 0 && kernel.longestQueueTime >= this.sliceMs) kernel.demandWorker()
    if (!kernel.mayShare) return
    const image = this.takeJob()
    if (image) this.begin(image)
  }
  protected await(p: Task, program: Program, bytes: () => Uint8Array): number {
    const source = bytes()
    // A promise comes back only after a turn of the event loop, which takes longer than a small program does.
    if (source.length <= AT_ONCE_BYTES && !program.work) {
      this.loadNow(program, source)
      return 0
    }
    this.load(program, source)
    return this.waitFor(p, program)
  }
  protected override compilesLater({ length }: Uint8Array): boolean {
    return length > AT_ONCE_BYTES
  }
  /** What `p` has become runs here. Undefined while that is still compiled. */
  private launchNext(p: Task, program: Program): Image | undefined {
    if (program.module) return this.launch(p)
    const bring = (): number => {
      if (!program.work) this.load(program, this.image.bytesOf(program.id))
      return this.waitFor(p, program)
    }
    // At once, because who goes on here next may compute for a while, or end `p`.
    if (!program.toRun.module && !program.failure) bring()
    this.apart(() =>
      this.launchLater(p, program, bring, (errno) => this.startCompiled(p, program, errno)),
    )
    return undefined
  }
  protected compileFor(
    p: Task,
    program: Program,
    file: ProgramFile,
    start: (errno: number) => Image | undefined,
  ): undefined {
    this.apart(() => this.startLater(p, program, file, start))
  }
  /**
   * Begins what waits before a program runs. This stack may be that of another one, which has filled it. `work` would fail by
   * that, and mostly nobody would hear it. So it gets a stack of its own, and still knows what was to be waited for.
   */
  private onOwnStack(work: () => Promise<void>): void {
    const { kernel } = this
    const { parkedAt } = kernel
    queueMicrotask(() => {
      kernel.parkedAt = parkedAt
      void work()
    })
  }
  /** The same for one that counts as running here from now on. */
  private apart(work: () => Promise<void>): void {
    this.resumed()
    this.onOwnStack(work)
  }
  private async startLater(
    p: Task,
    program: Program,
    file: ProgramFile,
    start: (errno: number) => Image | undefined,
  ): Promise<void> {
    await this.launchLater(p, program, () => this.compileFile(p, program, file), start)
    file.forget()
  }
  /**
   * `start` something in `p` once `program` is compiled, or can't be. `bring` begins that, and answers `BLOCK`, or why there are
   * no bytes. When there was no memory to compile it, only the first one who hears so ends. The next one finds no failure, and
   * brings it again.
   */
  private async launchLater(
    p: Task,
    program: Program,
    bring: () => number,
    start: (errno: number) => Image | undefined,
  ): Promise<void> {
    let result = BLOCK
    while (result === BLOCK && !program.toRun.module && !program.failure && !this.calls.gone(p)) {
      result = program.work ? this.waitFor(p, program) : bring()
      if (result === BLOCK) await this.pause(p)
    }
    // In the same turn, before others who wait look.
    const image = start(result === BLOCK ? 0 : -result)
    if (image) this.enter(image)
    else this.suspended()
  }
  protected bringFor(
    p: Task,
    program: Program,
    kind: Job,
    start: (errno: number) => Image | undefined,
  ): undefined {
    this.apart(async () => {
      const image = start(await this.brought(p, program, kind))
      if (image) this.enter(image)
      else this.suspended()
    })
  }
  /** 0 once `program` is here, also with its copies if a forked process is to go on in them, or when somebody has ended `p`. Else why not. */
  private async brought(p: Task, program: Program, kind: Job): Promise<number> {
    const { path: executable } = this.kernel.commands.of(p.home)
    const request = { executable, argv: p.argv, environ: p.environ }
    const isForked = kind === Job.Resume || kind === Job.ResumeWhole
    try {
      const result = await this.repeat(p, () => this.findAgain(p, program, request))
      if (result !== 0) return result === BLOCK ? 0 : -result
      const isWhole = !isForked || (await this.bringCopies(p, program))
      return isWhole || this.calls.gone(p) ? 0 : ENOMEM
    } catch (error) {
      return -this.brokenOff(error)
    } finally {
      this.endStart(p)
    }
  }
  protected goOnSaved(program: Program, saved: Snapshot): void {
    queueMicrotask(() => this.moveIn(program, [saved]))
  }
  protected launchWithRoom(p: Task, program: Program, at: Waiting): undefined {
    const start = (errno: number): void => {
      const image = this.startCompiled(p, program, -errno)
      if (image) this.enter(image)
      else this.suspended()
    }
    this.apart(() => this.withRoom(p, program, at, undefined, start))
  }
  /**
   * `goOn` with what `Room.toGoOn` answers once `p` need not wait any more, or with 0 when somebody has ended it. It has just
   * answered `BLOCK`, and only a pause takes away the `deadline` and the `needsRoom` that `p` has by that.
   */
  private async withRoom(
    p: Task,
    program: Program,
    at: Waiting,
    pages: number | undefined,
    goOn: (errno: number) => void,
  ): Promise<void> {
    await this.pause(p)
    const result = await this.repeat(p, () => this.room.toGoOn(p, program, at, pages))
    goOn(result === BLOCK ? 0 : result)
  }
  protected startCommand(p: Task, given: StartedAs): void {
    this.apart(() => this.startCommandLater(p, given))
  }
  private async startCommandLater(p: Task, given: StartedAs): Promise<void> {
    const image = this.launchCommand(p, await this.findFirst(p, given))
    if (image) this.enter(image)
    else this.suspended()
  }
  /** What `exec` answers for the first program. When it throws there is no program yet that could end by it. */
  private async findFirst(p: Task, { cwd, request }: StartedAs): Promise<number> {
    try {
      const unfinished = new Unfinished(p.slot)
      const errno = await this.repeat(p, () => this.calls.workIn(p, cwd, unfinished))
      return errno < 0 ? errno : await this.repeat(p, () => this.exec(p, request))
    } catch (error) {
      return this.brokenOff(error)
    }
  }
  /** Makes a call of `p` again until it need not wait. `BLOCK` when somebody has ended `p` first. */
  private async repeat(p: Task, call: () => number): Promise<number> {
    while (!this.calls.gone(p)) {
      const result = call()
      if (result !== BLOCK) return result
      await this.pause(p)
    }
    return BLOCK
  }
  protected awaitCompanion(p: Task, program: Program): number {
    this.loadCompanion(program)
    return this.waitFor(p, program)
  }

  // Programs

  protected dispatcher(image: Image, dispatch: () => number): () => Promise<number> {
    const { seat } = image.place
    const enter = this.entrance.dispatch(image.place.entry?.aroundHandlers(dispatch) ?? dispatch)
    return async () => {
      const { proc } = seat
      proc.handlers++
      this.kernel.critical(proc.slot, 1)
      try {
        return await this.throughForks(image, enter)
      } finally {
        this.kernel.endDispatch(proc.slot)
        proc.handlers--
      }
    }
  }
  /** Runs a signal handler to its end. Each `fork` in it saves its stack and comes back here. */
  private async throughForks(image: Image, enter: () => Promise<number>): Promise<number> {
    let flags = await enter()
    while (modeOf(image) !== Mode.NORMAL) flags = await (await this.forkHandler(image))()
    return flags
  }
  /** Answers what goes on with the handler in the parent. */
  private async forkHandler(image: Image): Promise<() => Promise<number>> {
    const p = image.place.seat.proc
    const { program } = image
    // Without more memory not all of its stack was saved, and without the copies it cannot go on.
    const canGoOn =
      modeOf(image) !== Mode.FAILED &&
      (await this.bringCopies(p, program)) &&
      this.getsCopies(image)
    if (this.calls.gone(p)) throw LEAVE
    if (!canGoOn) {
      p.over = signaled(Signal.KILL)
      image.spoiled = true
      throw LEAVE
    }
    const { map } = mapOf(program)
    const arena = endSaving(image, map)
    // The parent goes on at once, also after `vfork`, so the child gets a memory of its own.
    p.borrowed = false
    const copy = this.copyApart(image, p, (child) => {
      copyGlobals(image, child, map)
      // Its own start puts its stack back. If the program has broken what it saved, the child ends by that.
      const goOn = (): Promise<number> =>
        this.throughForks(child, this.entrance.dispatch(goOnInHandler(child, map, arena)))
      const leave = (): void => this.cannotLeave(child)
      child.start = () =>
        goOn().then(leave, (error: unknown) => {
          // `longjmp` to a function that only its parent is in.
          if (!(error instanceof WebAssembly.Exception)) throw error
          leave()
        })
    })
    if (copy) {
      this.stopClock(p)
      this.resumed()
      this.enter(copy)
      this.startClock(p)
    }
    return this.entrance.dispatch(goOnInHandler(image, map, arena))
  }
  /** What the handler has interrupted is only in the parent, see `handler-fork.ts`. */
  private cannotLeave({ program, place }: Image): void {
    this.options.diagnostic?.(
      `${program.name}: a process that was forked in a signal handler cannot return or jump out of it\n`,
    )
    place.seat.proc.over ??= signaled(Signal.KILL)
  }
  protected enter(first: Image): void {
    let image: Image | undefined = first
    while (image) {
      if (performance.now() - this.turnStart > this.sliceMs) {
        const next = image
        this.letLendersGo(next)
        // Commands that never wait would otherwise keep messages and timers out for as long as they last.
        return this.later(() => this.enter(next))
      }
      image = this.run(image)
    }
  }
  /**
   * A turn is used up. A loop of short commands never waits and never uses up a slice by itself, so whoever has lent it an
   * instance since an earlier turn would wait for as long as the loop lasts.
   */
  private letLendersGo(image: Image): void {
    const [first] = image.lenders
    if (first && first.proc.lentIn !== this.counters.turns) this.split(image, true)
  }
  /** Run one instance until it leaves or suspends. Answers what to run next here. */
  private run(image: Image): Image | undefined {
    return this.only(image, () => this.runOne(image))
  }
  /**
   * A nested start can run a sibling of any caller further down the stack, even through another
   * program's spawn and first wait. Give that caller its instance back before unwinding to it.
   * Include synchronous exit and trap handling, which can themselves enter another program.
   */
  private only(image: Image, step: () => Image | undefined): Image | undefined {
    const restore = image.place.seat.enter?.()
    try {
      return step()
    } catch (error) {
      return this.left(image, error)
    } finally {
      restore?.()
    }
  }
  private runOne(image: Image): Image | undefined {
    const p = image.place.seat.proc
    if (!this.mayRun(p)) {
      this.onOwnStack(() => this.stand(p).then(() => this.enter(image)))
      return undefined
    }
    const arriving = this.arrives(image)
    if (arriving) {
      const next = (): Image | undefined => (p.over === undefined ? image : this.left(image, LEAVE))
      return this.inTurns(image, arriving.then(next))
    }
    this.startClock(p)
    const done = image.start() as Promise<unknown>
    if (this.hasLeft(p, image)) {
      done.catch(() => {})
      return this.left(image, undefined)
    }
    done.then(
      () => this.go(this.only(image, () => this.returned(image))),
      (error: unknown) => this.go(this.left(image, error)),
    )
    return undefined
  }
  /** `_start` returns when `main` answers 0. That ends the program like `proc_exit`, so a handler that is due runs first here too. */
  private returned(image: Image): Image | undefined {
    const { seat, imports } = image.place
    const { proc } = seat
    const exit = imports.wasi_snapshot_preview1?.proc_exit
    const isOver = proc.over !== undefined || this.captured(image)
    if (!exit || isOver || proc.next || proc.moved || proc.slot !== proc.home)
      return this.left(image, undefined)
    if (!this.core.holdsBack(proc.slot, ALL_SIGNALS)) return this.left(image, undefined)
    Jspi.promising(exit)(0).catch((error: unknown) => this.go(this.left(image, error)))
    return undefined
  }
  /** It ended, called `exec` or forked without ever waiting, so its stack is gone already. */
  private hasLeft(p: Task, image: Image): boolean {
    if (p.handlers > 0) return false
    if (p.over !== undefined || p.next || p.moved) return true
    // A thread that traps before its stack is put back also looks as if it had forked. Only its promise says which it was.
    return p.entry === undefined && this.captured(image)
  }
  private go(image: Image | undefined): void {
    if (image) this.enter(image)
  }
  private left(image: Image, error: unknown): Image | undefined {
    const { proc } = image.place.seat
    if (proc.isAway) this.comeBack(proc)
    this.stopsComputing(proc)
    const departing = this.departs(image, error)
    if (departing)
      return this.inTurns(
        image,
        departing.then(() => this.left(image, error)),
      )
    if (error === undefined && this.captured(image)) {
      this.stopClock(proc)
      if (this.lacksCopies(image)) return this.inTurns(image, this.waitForCopies(image))
      if (this.kernel.hasThreads(proc.slot)) return this.inTurns(image, this.forkApart(image))
      this.standStill(proc)
      this.lend(image)
      return image
    }
    this.outcome(image, error)
    const { p, lender } = this.vacate(image)
    if (lender) this.resumed()
    // What it became runs first, on a stack of its own, and its parent goes on when that waits or ends.
    const next = p.next && this.launchNext(p, p.next)
    if (next) this.enter(next)
    else this.suspended()
    if (!lender || !this.computing.has(p) || !this.mayBeThrough(p))
      return lender && this.goOn(image, lender)
    p.heldParent = () => this.go(this.goOn(image, lender))
    this.suspended()
    return undefined
  }
  /**
   * The child of `lender` has left `image`. A shell that had to leave the first Worker returns there when that is idle, unless
   * there may be no memory for it.
   */
  private goOn(image: Image, lender: Snapshot): Image | undefined {
    const { program, lenders, number } = image
    const isAway =
      this.kernel.worker !== HOME &&
      number === NONE &&
      lenders.length === 0 &&
      this.kernel.isIdle(HOME, program.id, resumeJob(program)) &&
      !this.instances.mayRefuse(lender.pages)
    if (!isAway) return this.back(image, lender)
    const moving = lender.shared ? this.detached(image, lender) : lender
    if (!this.sendCaptured(program, moving, false)) return this.back(image, moving)
    this.slots.give(image)
    this.suspended()
    return undefined
  }
  private back(image: Image, lender: Snapshot): Image | undefined {
    const next = this.giveBack(image, lender)
    if (!next) this.suspended()
    return next
  }
  /** The fork of `image` takes some turns. What fails in it ends only this program, as in `only`. */
  private inTurns(image: Image, fork: Promise<Image | undefined>): undefined {
    void fork.then(
      (next) => this.go(next),
      (error: unknown) => this.go(this.left(image, error)),
    )
  }
  /**
   * The stack that `image` has saved needs copies that are not here, and the look before the fork did not see it. Nothing
   * is forked yet, but the program itself needs them to go on as well, so it waits here. Meanwhile the engine may have refused a
   * memory, so it asks for its room once more, while it can still hear that there is none. Answers what runs next.
   */
  private async waitForCopies(image: Image): Promise<Image | undefined> {
    const p = image.place.seat.proc
    this.counters.unforeseen++
    const isWhole = await this.bringCopies(p, image.program)
    const canGoOn = isWhole && this.getsCopies(image)
    const errno = canGoOn ? await this.repeat(p, () => this.roomToFork(p, image)) : BLOCK
    if (errno === 0) return this.left(image, undefined)
    if (errno !== BLOCK) {
      this.forkFailed(image, p, errno)
      return image
    }
    if (!this.calls.gone(p)) p.over = signaled(Signal.KILL)
    image.spoiled = true
    return this.left(image, LEAVE)
  }
  /** Answers whether all copies are here at last. */
  private async bringCopies(p: Task, program: Program): Promise<boolean> {
    for (let failures = 0; !program.isWhole && !this.calls.gone(p) && failures < COPY_TRIES;) {
      this.awaitCompanion(p, program)
      await this.wait(p)
      if (this.takeForkFailure(program, p) === 0) continue
      this.kernel.blockUntil(p.slot)
      p.deadline = performance.now() + COPY_RETRY_MS * 2 ** failures++
      await this.wait(p)
    }
    return program.isWhole
  }
  /** One of several threads forks. The others stand still while their memory is copied. Answers what goes on in the parent. */
  private async forkApart(image: Image): Promise<Image> {
    const p = image.place.seat.proc
    const arena = arenaOf(image)
    const child = await this.copyWhileHeld(image, p, (copy, { entry }) =>
      this.goOnFrom(copy, arena, entry),
    )
    this.goOnFrom(image, arena, p.entry)
    if (child) {
      this.resumed()
      this.enter(child)
    }
    return image
  }
  /**
   * As `Calls.forkCall`. The child fills its mappings from the files when it begins, and `p` can still stand still then. So what `p` has
   * stored is in the files before the copy. While the others stop, `p` waits with `pause`: with `wait` it would stand still itself until
   * nobody holds the threads, and it is the one that does.
   */
  async forkCall(p: Task, record: number): Promise<number> {
    await this.outside(p, () => this.forkOutside(p, record))
    return this.calls.gone(p) ? GONE : p.forkResult
  }
  private async forkOutside(p: Task, record: number): Promise<void> {
    this.stopClock(p)
    const errno = await this.repeat(p, () => this.mayForkCall(p))
    if (errno === BLOCK) return
    if (errno === 0) await this.beginInCopy(p, record)
    else p.forkResult = errno
    // Also one that is refused may have waited. It may have been stopped meanwhile, or another thread copies their memory now.
    if (!this.mayRun(p)) await this.stand(p)
    this.startClock(p)
  }
  private async beginInCopy(p: Task, record: number): Promise<void> {
    const child = await this.copyWhileHeld(p.image!, p, (copy, task) => {
      task.entry = { number: MAIN_THREAD, argument: record }
      this.beginThread(task, copy, task.entry)
    })
    if (!child) return
    this.stopClock(p)
    this.resumed()
    this.enter(child)
  }
  /** Copies the memory of `image` for a child while no other thread of `p` runs, and `goOn` says where that begins. */
  private async copyWhileHeld(
    image: Image,
    p: Task,
    goOn: (copy: Image, child: Task) => void,
  ): Promise<Image | undefined> {
    try {
      const holding = this.holdOthers(p)
      while (!holding.next().done) await this.pause(p)
      p.forkResult = -EAGAIN
      if (this.calls.gone(p)) return undefined
      return this.copyApart(image, p, goOn)
    } finally {
      this.kernel.changes.releaseThreads(p.slot)
    }
  }
  /** Puts the stack at `arena` back when `image` starts. If the program has broken what it saved, it ends by that. */
  private goOnFrom(image: Image, arena: number, entry: ThreadEntry | undefined): void {
    image.start = () => {
      rewind(image, arena, entry, this.entrance)
      return image.start()
    }
  }
  protected started(child: Task): Image | undefined {
    const image = this.launch(child)
    if (image) this.resumed()
    return image
  }

  /** The borrowing child has to wait, or has run long, so its parent moves to an instance of its own. */
  protected alone(image: Image): boolean {
    if (image.lenders.length > 0) this.split(image, false)
    return image.lenders.length === 0
  }
  protected split(image: Image, childGoesOn: boolean): void {
    const lenders = this.free(image)
    const lender = this.nextLender(lenders)
    if (!lender) return
    this.counters.splits++
    // The child keeps computing: the parent does not have to share a Worker with it. One that has reserved an instance here stays,
    // because there may be none for it elsewhere.
    const mayLeave = childGoesOn && lenders.length === 0 && !this.room.has(lender.proc)
    if (mayLeave && this.sendCaptured(image.program, lender, false)) return
    queueMicrotask(() => this.moveIn(image.program, lenders.concat(lender)))
  }
  /** The last of `lenders` that lives gets an instance, and the others wait behind it. One for which there is none ends. */
  private moveIn(program: Program, lenders: Snapshot[]): void {
    for (let lender = this.nextLender(lenders); lender; lender = this.nextLender(lenders)) {
      const at: Waiting = { rounds: undefined }
      const errno = this.room.toGoOn(lender.proc, program, at, lender.pages)
      if (errno === BLOCK) return this.moveInWithRoom(program, lenders, lender, at)
      const home = this.room.take(lender.proc, program)
      if (home) {
        this.resumed()
        return this.goHome(home, lenders, lender)
      }
      this.bury(lender, lenders)
    }
  }
  protected goOnWithRoom(program: Program, saved: Snapshot, at: Waiting): undefined {
    this.moveInWithRoom(program, [], saved, at)
  }
  /** The same once there is room for `first`. */
  private moveInWithRoom(
    program: Program,
    lenders: Snapshot[],
    first: Snapshot,
    at: Waiting,
  ): void {
    const goOn = (): void => {
      const home = this.room.take(first.proc, program)
      if (home) return this.goHome(home, lenders, first)
      this.suspended()
      this.bury(first, lenders)
      this.moveIn(program, lenders)
    }
    this.apart(() => this.withRoom(first.proc, program, at, first.pages, goOn))
  }
  private goHome(home: Image, lenders: Snapshot[], first: Snapshot): void {
    home.lenders = lenders
    this.go(this.back(home, first))
  }
}
