import { drainMicrotasks } from "bun:jsc"
import { Actor, ActorKilledError, type ActorWorld } from "./actor.ts"
import { digestOf } from "./canonical.ts"
import { TransferablePort, type ClonedMessage } from "./clone.ts"
import type { Decisions, RecordedPick } from "./decisions.ts"
import { withPlainAborts } from "./engine-errors.ts"
import { errorCause, firstLineOf } from "./errors.ts"
import { EventQueue, TICKS_PER_MS, type SimEvent, type Tick } from "./events.ts"
import { globalsFor, type BrowserGlobals } from "./globals.ts"
import type { ActorWork } from "./host.ts"
import { Channels, SimMessagePort } from "./ports.ts"
import type { Program } from "./program.ts"
import { PropertyLedger, WorldProperty } from "./properties.ts"
import { RandomStream, type Seed } from "./random.ts"
import { UnrepeatableTextError, withStacksOfPrograms } from "./stacks.ts"
import { timerQueue } from "./time.ts"
import { Verdict, type TraceWriter } from "./trace.ts"
import { WaiterTable } from "./waits.ts"

const DEFAULT_MAX_EVENTS = 50_000
const NO_DELAY: readonly Tick[] = [0]

export interface WorldOptions {
  readonly seed: Seed
  readonly decisions: Decisions
  readonly trace: TraceWriter
  /** How long a message, wake or device reply may take. The first is the plainest. */
  readonly delays?: readonly Tick[]
  /** Give up on a run that has not ended by then. */
  readonly maxEvents?: number
}

/** What an actor still holds of the world. All of it is back to its start once the actor let go. */
export interface ActorResources {
  /** Message ports that still reach another. */
  readonly ports: number
  /** Timers and timeouts yet to fire. */
  readonly timers: number
  /** Shared-memory waits. */
  readonly waiters: number
}

/** The event under way, and what the trace says about it. */
interface Turn {
  readonly event: SimEvent<Actor>
  readonly ready: readonly SimEvent<Actor>[]
  readonly picks: RecordedPick[]
  readonly notes: unknown[]
}

interface PendingCall {
  readonly actor: Actor
  readonly label: string
  readonly reject: (error: unknown) => void
}

/** Something used the simulation while no event of the caller was running. */
class HostEscapeError extends Error {
  override readonly name = "HostEscapeError"
}

/** One turn of the engine's own event loop. It reports rejections and lets escaped work show itself. */
function hostTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

/**
 * One simulated browser: its clock, its actors and everything that crosses between them. Every effect
 * is an event that this class runs to completion before it picks the next, so a run is a function
 * of the seed and the code. Run one world at a time in a process: microtasks are shared.
 */
export class World implements ActorWorld {
  private static running = false
  readonly properties = new PropertyLedger()
  readonly channels = new Channels((message) => this.describeMessage(message))
  readonly waiters = new WaiterTable()
  /** Runs the scenario itself, which waits for replies like any other actor. */
  readonly scenario: Actor
  private readonly queue = new EventQueue<Actor>()
  private readonly actors = new Set<Actor>()
  private readonly incarnations = new Map<string, number>()
  private readonly shared = new Map<SharedArrayBuffer, string>()
  private readonly calls = new Set<PendingCall>()
  private readonly swarm = new Map<string, boolean>()
  private readonly delays: readonly Tick[]
  private readonly maxEvents: number
  private turn: Turn | undefined
  private events = 0
  private lastId = 0
  private finished = false
  /** An error of the simulator itself, such as a diverging replay. It ends the run at once. */
  private fault: { readonly error: unknown } | undefined

  constructor(private readonly options: WorldOptions) {
    this.delays = options.delays ?? NO_DELAY
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS
    this.scenario = this.createActor("scenario")
  }

  get now(): Tick {
    return this.queue.now
  }

  /** Whose event is under way: `undefined` between events and during the world's own. */
  get running(): Actor | undefined {
    return this.turn?.event.target
  }

  /** How many events have run. */
  get eventCount(): number {
    return this.events
  }

  /**
   * Start `program` as the next incarnation of `id`. Calls made meanwhile wait for it. `browser`
   * supplies the globals of an actor that lives in one.
   */
  spawn<Exports>(
    id: string,
    program: Program<Exports>,
    browser?: (actor: Actor<Exports>) => BrowserGlobals,
  ): Actor<Exports> {
    const actor = this.createActor<Exports>(id)
    actor.boot(program, globalsFor(actor, this, browser?.(actor)))
    return actor
  }

  /** Run `task` inside `actor`, and answer the scenario in a later event. */
  call<Exports, Result>(
    actor: Actor<Exports>,
    label: string,
    task: (exports: Exports) => Result,
  ): Promise<Awaited<Result>> {
    const { promise, resolve, reject } = Promise.withResolvers<Awaited<Result>>()
    const pending: PendingCall = { actor: actor as Actor, label, reject }
    if (!actor.alive) {
      this.refuse(pending)
      return promise
    }
    const answer = (settle: () => void): void => {
      // Cut off in the middle: the kill that follows tells the caller.
      if (!actor.alive) return
      this.calls.delete(pending)
      this.reply(label, settle)
    }
    const run = async (): Promise<Awaited<Result>> => await task(actor.program)
    this.calls.add(pending)
    actor.post({
      kind: "call",
      queue: actor.callQueue,
      detail: label,
      delay: this.transit(),
      run: () => {
        void run().then(
          (value) => answer(() => resolve(value)),
          (error: unknown) => answer(() => reject(error)),
        )
      },
    })
    return promise
  }

  /** End `actor` as a crash does: no turn, reply or cleanup of its own follows. */
  kill(actor: Actor): void {
    this.assertRunning("kill")
    if (!this.actors.has(actor)) return
    actor.end()
    this.actors.delete(actor)
    this.waiters.drop(actor)
    for (const call of Array.from(this.calls).filter((pending) => pending.actor === actor)) {
      this.calls.delete(call)
      this.refuse(call)
    }
  }

  /**
   * End `actor` within its own event, such as in the middle of a write. Whatever its code still does
   * has no effect: every simulated global throws, and its errors count for nothing. The rest of
   * `kill` follows in an event of its own, once the engine has left the actor's code.
   */
  cut(actor: Actor): void {
    this.note({ cut: actor.name })
    actor.cut()
    this.schedule("kill", 0, () => this.kill(actor))
  }

  /** Tell the caller, in a later event, that nobody is left to answer. */
  private refuse({ actor, label, reject }: PendingCall): void {
    this.reply(label, () => reject(new ActorKilledError(`${actor.name} was killed`)))
  }

  freeze(actor: Actor): void {
    this.note({ freeze: actor.name })
    actor.freeze()
  }

  thaw(actor: Actor): void {
    this.note({ thaw: actor.name })
    actor.thaw()
  }

  /** Do the world's own work in an event of its own, such as a crash. */
  schedule(kind: string, delay: Tick, run: () => void): void {
    this.perform({ kind, queue: `world:${kind}`, delay, run })
  }

  /** Do work that belongs to no actor, so that it outlives whoever asked for it. */
  perform(work: ActorWork): SimEvent {
    return this.add(undefined, work)
  }

  resources(actor: Actor): ActorResources {
    return {
      ports: this.channels.connectedTo(actor),
      timers: this.queue.pending(timerQueue(actor)),
      waiters: this.waiters.waitsOf(actor),
    }
  }

  /** Fail the run if `promise` is still pending `ms` of virtual time from now. */
  async within<T>(label: string, ms: number, promise: Promise<T>): Promise<T> {
    let settled = false
    this.schedule("deadline", ms * TICKS_PER_MS, () => {
      const detail = settled ? "" : this.waitChain()
      this.properties.always(
        WorldProperty.PROGRESS,
        settled,
        `${label} missed its deadline`,
        detail,
      )
    })
    try {
      return await promise
    } finally {
      settled = true
    }
  }

  pick(stream: string, options: number): number {
    const turn = this.assertRunning(stream)
    if (options <= 1) return 0
    try {
      const choice = this.options.decisions.pick(stream, options)
      turn.picks.push([stream, options, choice])
      return choice
    } catch (error) {
      this.fault ??= { error }
      throw error
    }
  }

  /**
   * Whether to inject a rare but legal failure here. Each seed turns a site on or off as a whole, so
   * that one common fault does not hide what the others would reach.
   */
  buggify(site: string, oneIn: number): boolean {
    const enabled = this.swarm.getOrInsertComputed(site, () => this.pick(`swarm ${site}`, 2) === 1)
    return enabled && this.pick(`buggify ${site}`, oneIn) === 1
  }

  transit(): Tick {
    return this.delays[this.pick("delay", this.delays.length)]!
  }

  /** Put a fact about the simulated state in the trace. */
  note(fact: unknown): void {
    this.assertRunning("note").notes.push(fact)
  }

  sometimes(property: string): void {
    this.note({ sometimes: property })
    this.properties.sometimes(property)
  }

  always(property: string, holds: boolean, cause: string, detail?: string): void {
    this.properties.always(property, holds, cause, detail)
  }

  enter(actor: Actor, api: string): void {
    if (this.running !== actor) this.escaped(`${actor.id} used ${api} outside its own event`)
    if (!actor.alive) throw new ActorKilledError(`${actor.name} was killed`)
  }

  post(target: Actor, work: ActorWork): SimEvent {
    this.assertRunning(work.kind)
    return this.add(target, work)
  }

  failed(actor: Actor, error: unknown): void {
    if (error instanceof HostEscapeError || !actor.alive) return
    const message = errorCause(error)
    const cause = firstLineOf(message)
    this.properties.always(
      WorldProperty.NO_UNHANDLED_ERROR,
      false,
      `${actor.id}: ${cause}`,
      `during event ${this.turn?.event.id ?? "none"}${message.slice(cause.length)}`,
    )
  }

  /** Run `scenario` to its end, or to the first violation. */
  async run(scenario: () => Promise<void>): Promise<Verdict> {
    if (World.running) throw new Error("A World is already running in this process")
    this.add(this.scenario, {
      kind: "scenario",
      queue: this.scenario.callQueue,
      run: () => {
        void scenario().then(
          () => (this.finished = true),
          (error: unknown) => this.failed(this.scenario, error),
        )
      },
    })
    World.running = true
    try {
      const verdict = await withStacksOfPrograms(() => withPlainAborts(() => this.runEvents()))
      const { violation } = this.properties
      this.options.trace.end({
        end: verdict,
        events: this.events,
        at: this.now,
        violation,
        coverage: this.properties.coverage(),
      })
      return verdict
    } finally {
      World.running = false
      for (const actor of this.actors) actor.end()
    }
  }

  private async runEvents(): Promise<Verdict> {
    while (!this.finished) {
      if (this.events >= this.maxEvents) return Verdict.INCOMPLETE
      const ready = this.queue.eligible()
      if (ready.length === 0) this.stalled()
      else await this.step(ready)
      if (this.properties.violation) return Verdict.FAILED
    }
    return Verdict.PASSED
  }

  /** One event, every microtask it causes, then one host turn in which nothing more may happen. */
  private async step(ready: readonly SimEvent<Actor>[]): Promise<void> {
    const turn = this.choose(ready)
    const { event } = turn
    this.turn = turn
    this.events += 1
    if (event.target) event.target.runTask(event.run)
    else event.run()
    drainMicrotasks()
    this.turn = undefined
    await hostTurn()
    if (this.fault) throw this.fault.error
    if (!this.properties.violation) {
      this.properties.always(WorldProperty.NO_HOST_ESCAPE, true, "")
      this.properties.always(WorldProperty.NO_UNHANDLED_ERROR, true, "")
    }
    this.record(turn)
  }

  private choose(ready: readonly SimEvent<Actor>[]): Turn {
    const picks: RecordedPick[] = []
    let chosen = 0
    if (ready.length > 1) {
      chosen = this.options.decisions.pick("schedule", ready.length)
      picks.push(["schedule", ready.length, chosen])
    }
    const event = ready[chosen]!
    this.queue.take(event)
    return { event, ready, picks, notes: [] }
  }

  private record({ event, ready, picks, notes }: Turn): void {
    this.options.trace.event({
      id: event.id,
      cause: event.cause,
      at: this.now,
      on: event.target?.name ?? "world",
      kind: event.kind,
      queue: event.queue,
      detail: event.detail,
      ready: ready.length > 1 ? ready.map(({ id }) => id) : undefined,
      picks: picks.length > 0 ? picks : undefined,
      notes: notes.length > 0 ? notes : undefined,
    })
  }

  private add(target: Actor | undefined, work: ActorWork): SimEvent<Actor> {
    const { kind, queue, detail, run, delay = 0 } = work
    this.lastId += 1
    const due = work.byDueTime ? this.now + delay : this.queue.dueInOrder(queue, delay)
    const cause = this.turn?.event.id ?? 0
    const event = {
      id: this.lastId,
      cause,
      due,
      queue,
      kind,
      detail,
      target,
      run,
      cancelled: false,
    }
    this.queue.add(event)
    return event
  }

  private createActor<Exports>(id: string): Actor<Exports> {
    const incarnation = (this.incarnations.get(id) ?? 0) + 1
    this.incarnations.set(id, incarnation)
    const entropy = new RandomStream(this.options.seed, `entropy ${id}#${incarnation}`)
    const actor = new Actor<Exports>(this, id, incarnation, entropy)
    this.actors.add(actor as Actor)
    return actor
  }

  private reply(label: string, settle: () => void): void {
    this.scenario.post({
      kind: "reply",
      queue: "replies",
      detail: label,
      delay: this.transit(),
      run: settle,
    })
  }

  private assertRunning(api: string): Turn {
    return this.turn ?? this.escaped(`${api} was used while no event ran`)
  }

  private escaped(cause: string): never {
    this.properties.always(WorldProperty.NO_HOST_ESCAPE, false, cause)
    throw new HostEscapeError(cause)
  }

  private stalled(): void {
    const cause = "nothing left to run can finish the scenario"
    this.properties.always(WorldProperty.PROGRESS, false, cause, this.waitChain())
  }

  /** What the scenario waits for, and what the actors wait for in turn. */
  private waitChain(): string {
    const calls = Array.from(this.calls, ({ actor, label }) => `${label} in ${actor.name}`)
    const waits = this.waiters.waiting().map((waiter) => `shared memory wait of ${waiter}`)
    return calls.concat(waits).join("; ") || "no call is pending"
  }

  private describeMessage({ value }: ClonedMessage): unknown {
    const type = (value as { type?: unknown } | null)?.type
    const digest = this.digest(value)
    return typeof type === "string" || typeof type === "number" ? { type, digest } : { digest }
  }

  /** The program is in the middle of a send, and it is not to blame for a text that no run can repeat. */
  private digest(value: unknown): string | undefined {
    try {
      return digestOf(value, (item) => this.nameOf(item))
    } catch (error) {
      if (!(error instanceof UnrepeatableTextError)) throw error
      this.fault ??= { error }
      return undefined
    }
  }

  private nameOf(value: object): string | undefined {
    if (value instanceof SimMessagePort) return value.name
    if (value instanceof TransferablePort) return "port"
    if (!(value instanceof SharedArrayBuffer)) return undefined
    return this.shared.getOrInsertComputed(value, () => `shared:${this.shared.size + 1}`)
  }
}
