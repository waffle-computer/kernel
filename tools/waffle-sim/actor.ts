import type { SimEvent, Tick } from "./events.ts"
import type { ActorHost, ActorWork } from "./host.ts"
import type { Program, ProgramGlobals } from "./program.ts"
import type { RandomStream } from "./random.ts"

/** The caller waited for an actor that died first. */
export class ActorKilledError extends Error {
  override readonly name = "ActorKilledError"
}

/** What an actor asks of its world. */
export interface ActorWorld {
  readonly now: Tick
  enter(actor: Actor, api: string): void
  post(target: Actor, work: ActorWork): SimEvent
  transit(): Tick
  note(fact: unknown): void
  /** The actor threw, or left a rejection unhandled. */
  failed(actor: Actor, error: unknown): void
}

/** A page or a Worker: one incarnation, with its own module state, globals and error handling. */
export class Actor<Exports = unknown> implements ActorHost {
  readonly name: string
  alive = true
  bornAt: Tick = 0
  /** Hears of an error the actor did not catch first, and answers whether that settles it. */
  uncaught: ((error: unknown) => boolean) | undefined
  private stopped = false
  private readonly ending = new AbortController()
  readonly ended = this.ending.signal
  private exports: Exports | undefined
  private graph: Bun.ModuleGraph | undefined

  constructor(
    private readonly world: ActorWorld,
    readonly id: string,
    readonly incarnation: number,
    readonly entropy: RandomStream,
  ) {
    this.name = `${id}#${incarnation}`
  }

  get now(): Tick {
    return this.world.now
  }

  get frozen(): boolean {
    return this.stopped
  }

  /** Hold back every event of this actor, as a browser does with a hidden page. */
  freeze(): void {
    this.stopped = true
  }

  thaw(): void {
    this.stopped = false
  }

  /** What the program exports, once it has started. */
  get program(): Exports {
    if (this.exports === undefined) throw new Error(`${this.name} has not started`)
    return this.exports
  }

  boot(program: Program<Exports>, globals: ProgramGlobals): void {
    this.post({
      kind: "boot",
      queue: this.callQueue,
      run: () => {
        this.bornAt = this.now
        this.exports = program.boot(globals)
      },
    })
  }

  /** Calls into the actor run in order, behind its start. */
  get callQueue(): string {
    return `calls:${this.name}`
  }

  /**
   * Run `task` as this actor. A throw is the actor's own uncaught error. Its module graph is made
   * here, between events: one made inside the code of another actor goes when that actor does.
   */
  runTask(task: () => void): void {
    this.graph ??= new Bun.ModuleGraph({ onError: (error) => this.world.failed(this, error) })
    try {
      this.graph.run(task)
    } catch (error) {
      this.world.failed(this, error)
    }
  }

  enter(api: string): void {
    this.world.enter(this, api)
  }

  post(work: ActorWork): SimEvent {
    return this.world.post(this, work)
  }

  transit(): Tick {
    return this.world.transit()
  }

  note(fact: unknown): void {
    this.world.note(fact)
  }

  /**
   * Stop counting what the actor does, though the engine may still be in its code. `end` follows
   * between events.
   */
  cut(): void {
    this.alive = false
  }

  /** Only between events: the engine still runs microtasks this actor has queued. */
  end(): void {
    this.alive = false
    this.graph?.dispose()
    this.ending.abort()
  }
}
