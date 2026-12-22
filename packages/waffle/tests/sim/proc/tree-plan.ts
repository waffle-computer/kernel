/** What the scenario and the processes of a tree say to each other. */

export const StepKind = {
  /** Start a process that follows a plan of its own. */
  SPAWN: "spawn",
  /** Wait until any child has ended. */
  WAIT: "wait",
  /** Send a signal to a child that it has not yet heard the end of. */
  KILL: "kill",
  PAUSE: "pause",
} as const

export type Step =
  | { readonly kind: typeof StepKind.SPAWN; readonly plan: Plan; readonly leads: boolean }
  | { readonly kind: typeof StepKind.WAIT }
  | {
      readonly kind: typeof StepKind.KILL
      readonly child: number
      readonly signal: number
      /** Send it to the whole group, if the child leads one. */
      readonly group: boolean
    }
  | { readonly kind: typeof StepKind.PAUSE; readonly ms: number }

/** What one process does from its start to its end. */
export interface Plan {
  readonly steps: readonly Step[]
  /** Whether it waits for all its children before it ends. */
  readonly reaps: boolean
  /** Its exit status. */
  readonly code: number
}

/** Environment variables: a process's plan, and its name. */
export const PLAN = "PLAN"
export const NAME = "NAME"
/** The first process. The `n`th child of a process has the parent's name, a dot and `n`. */
export const ROOT = "0"

export function childName(parent: string, index: number): string {
  return `${parent}.${index}`
}

/** What a process tells its terminal, each as one line. */
export const Told = {
  STARTED: "started",
  SPAWNED: "spawned",
  WAITED: "waited",
  CHILDLESS: "childless",
  KILLING: "killing",
  KILLED: "killed",
  REFUSED: "refused",
  ENDING: "ending",
} as const

export type Line = { readonly who: string } & (
  | {
      readonly told: typeof Told.STARTED
      readonly pid: number
      readonly parent: number
      readonly group: number
    }
  | {
      readonly told: typeof Told.SPAWNED
      readonly child: string
      readonly pid: number
      /** The child's group, as its parent sees it. */
      readonly group: number
    }
  | {
      readonly told: typeof Told.WAITED
      readonly pid: number
      readonly code: number
      readonly status: number
    }
  | { readonly told: typeof Told.CHILDLESS }
  | {
      readonly told: typeof Told.KILLING | typeof Told.KILLED
      readonly child: string
      readonly signal: number
      /** It is for the whole group that the child leads. */
      readonly group: boolean
    }
  | { readonly told: typeof Told.REFUSED; readonly step: string; readonly error: string }
  | { readonly told: typeof Told.ENDING }
)
