import { ENTRY_SCRIPT, fc, ScriptFate, type HeldScript } from "../simulator.ts"

/** The scripts that a waking Worker needs one after another. */
export const WakeScript = {
  ENTRY: ENTRY_SCRIPT,
  /** What runs an image: `browser/worker.ts`. */
  CODE: "worker",
  /** What it needs once it has claimed the image that it is to wake. */
  SLEEP: "worker_sleep",
  RESTORE: "restore",
} as const
export type WakeScript = (typeof WakeScript)[keyof typeof WakeScript]

/** One script that does not simply arrive. */
export interface Trouble {
  readonly script: WakeScript
  readonly fate: typeof ScriptFate.HOLD | typeof ScriptFate.FAIL
  /** How many Workers get the script first. */
  readonly after: number
}

const { ENTRY, CODE, SLEEP, RESTORE } = WakeScript
const { HOLD, FAIL } = ScriptFate

export const troubles: fc.Arbitrary<readonly Trouble[]> = fc.array(
  fc.record({
    script: fc.constantFrom(ENTRY, CODE, SLEEP, RESTORE),
    fate: fc.constantFrom(HOLD, HOLD, FAIL),
    after: fc.nat({ max: 1 }),
  }),
  { maxLength: 2, size: "max" },
)

/** It meets the first wake, and most often keeps the Worker from its very first script. */
export const wakeTrouble: fc.Arbitrary<Trouble> = fc.record({
  script: fc.constantFrom(ENTRY, ENTRY, ENTRY, CODE, SLEEP, RESTORE),
  fate: fc.constantFrom(HOLD, HOLD, FAIL),
  after: fc.constant(0),
})

/** Decides what becomes of the scripts of every Worker but the first, which starts the program. */
export class ScriptTrouble {
  private readonly asked = new Map<string, number>()
  private readonly pending: Set<Trouble>

  constructor(
    troubles: readonly Trouble[],
    private readonly appliesTo: (client: string) => boolean,
  ) {
    this.pending = new Set(troubles)
  }

  fateOf(client: string, script: string): ScriptFate {
    if (!this.appliesTo(client)) return ScriptFate.ARRIVE
    const before = this.asked.get(script) ?? 0
    this.asked.set(script, before + 1)
    const isDue = (trouble: Trouble) => trouble.script === script && trouble.after <= before
    const trouble = Array.from(this.pending).find(isDue)
    if (!trouble) return ScriptFate.ARRIVE
    this.pending.delete(trouble)
    return trouble.fate
  }
}

/** What a failed load looks like to code that does not catch it. */
export function isFailedLoad(error: unknown): boolean {
  return error instanceof TypeError && error.message.startsWith("Failed to fetch")
}

export function arrive(scripts: readonly HeldScript[]): void {
  for (const script of scripts) script.settle(ScriptFate.ARRIVE)
}
