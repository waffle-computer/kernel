import type { Actor } from "../actor.ts"
import type { ImportScript } from "../scripts.ts"

/** What becomes of a script that a client asks the network for. */
export const ScriptFate = {
  ARRIVE: "arrive",
  FAIL: "fail",
  /** It is on its way until the suite says what becomes of it. */
  HOLD: "hold",
} as const
export type ScriptFate = (typeof ScriptFate)[keyof typeof ScriptFate]

/** The script that a Worker starts with, as `BrowserOptions.scriptFate` hears of it. */
export const ENTRY_SCRIPT = "entry"

/** A script on its way to `client`. */
export interface HeldScript {
  readonly client: string
  readonly script: string
  settle(fate: Exclude<ScriptFate, typeof ScriptFate.HOLD>): void
}

export interface ScriptRequest {
  readonly actor: Actor
  readonly script: string
  readonly arrived: () => void
  readonly failed: () => void
}

/** The scripts of a site that its clients still wait for. */
export class Scripts {
  private readonly held = new Set<HeldScript>()

  constructor(private readonly fateOf: (client: string, script: string) => ScriptFate) {}

  /** Every script that the suite holds for a client that is still there. */
  waiting(): readonly HeldScript[] {
    return Array.from(this.held)
  }

  /** Ask for a script. What becomes of it is news from the network, in an event of its own. */
  request({ actor, script, arrived, failed }: ScriptRequest): void {
    const settle = (fate: ScriptFate) => (fate === ScriptFate.FAIL ? failed() : arrived())
    const fate = this.fateOf(actor.name, script)
    if (fate !== ScriptFate.HOLD) return settle(fate)
    const held: HeldScript = {
      client: actor.name,
      script,
      settle: (late) => {
        if (this.held.delete(held) && actor.alive) settle(late)
      },
    }
    this.held.add(held)
  }

  /** Nobody waits for the scripts of a client that is gone. */
  drop(actor: Actor): void {
    for (const script of this.held) if (script.client === actor.name) this.held.delete(script)
  }

  /** What `import()` does in `actor`: it asks for a script once, and again only after a failure. */
  importerFor(actor: Actor): ImportScript {
    const loads = new Map<string, Promise<void>>()
    const load = (script: string): Promise<void> => {
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      const post = (run: () => void) =>
        actor.post({
          kind: "script",
          queue: `scripts:${actor.name}:${script}`,
          detail: script,
          delay: actor.transit(),
          run,
        })
      const failed = () => {
        loads.delete(script)
        reject(new TypeError(`Failed to fetch dynamically imported module: ${script}`))
      }
      this.request({ actor, script, arrived: () => post(resolve), failed: () => post(failed) })
      return promise
    }
    return (script, evaluate) => {
      actor.enter("import()")
      return loads.getOrInsertComputed(script, load).then(evaluate)
    }
  }
}
