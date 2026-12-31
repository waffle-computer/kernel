/** What the runner hands to the process that has one browser, and what it hears back. */
import { LOCK_MISUSED } from "../core.ts"
import type { Side } from "../speed/sides.ts"
import type { Engine, Kernel } from "./names.ts"

export interface Plan {
  readonly suite: string
  readonly engine: Engine
  readonly kernel: Kernel
  /** One of the parts that the suite has. */
  readonly part: string
  /** Only cases with one of these in their names. All when there are none. */
  readonly wanted: readonly string[]
  /** Cases that an earlier browser has done, or that ended it. */
  readonly done: readonly string[]
  readonly limitMs: number
  /** For a case that is known to fail, as a whole. Without it only the usual limits of its programs count. */
  readonly knownLimitMs?: number | undefined
  /** The run's folder, with everything that was built. */
  readonly folder: string
  /** The builds for this suite, prepared before any browser starts. */
  readonly sides: readonly Side[]
  readonly rows: string
  readonly log: string
  /** What the browser's own processes write, which tells why one of them has ended itself. */
  readonly browserLog: string
}
export const planned = {
  site: (folder: string, site: string): string => `${folder}/sites/${site}`,
  /** Compiled programs. */
  programs: (folder: string, kernel: Kernel): string => `${folder}/programs-${kernel}`,
  /** Lists of all programs that a suite has. */
  lists: (folder: string, kernel: Kernel, suite: string): string =>
    `${folder}/lists-${kernel}/${suite}`,
  linux: (folder: string): string => `${folder}/linux`,
}

export const namesMisuse = (text: string | undefined): boolean =>
  text?.includes(LOCK_MISUSED) ?? false

export const RowKind = {
  /** All cases that this part will run. */
  Cases: "cases",
  Begin: "begin",
  End: "end",
  /** Something to read, such as a time. */
  Note: "note",
  /** The page said that the kernel's lock was misused, in the case that runs or between two. */
  Misuse: "misuse",
  /** The part came to its end. */
  Over: "over",
} as const
export type Row =
  | { readonly kind: typeof RowKind.Cases; readonly names: readonly string[] }
  | { readonly kind: typeof RowKind.Begin; readonly name: string }
  | ({ readonly kind: typeof RowKind.End } & Result)
  | { readonly kind: typeof RowKind.Note; readonly text: string }
  | { readonly kind: typeof RowKind.Misuse; readonly problem: string }
  | { readonly kind: typeof RowKind.Over; readonly version: string }

export interface Result {
  readonly name: string
  readonly ms: number
  /** Nothing when it is right. */
  readonly problem?: string
  /** Why it is known to fail. */
  readonly known?: string
  /** It was ended after `knownLimitMs`. Nobody knows whether it would have been right later. */
  readonly isCut?: boolean
  /** The whole run was stopped while it was under way. Nobody knows whether it would have been right. */
  readonly isInterrupted?: boolean
}
