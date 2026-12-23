/** What the runner hands to the process that has one browser, and what it hears back. */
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
  /** The run's folder, with everything that was built. */
  readonly folder: string
  readonly rows: string
  readonly log: string
}
export const planned = {
  site: (folder: string, site: string): string => `${folder}/sites/${site}`,
  /** Compiled programs. */
  programs: (folder: string): string => `${folder}/programs`,
  /** Lists of all programs that a suite has. */
  lists: (folder: string, suite: string): string => `${folder}/lists/${suite}`,
  linux: (folder: string): string => `${folder}/linux`,
}

export const RowKind = {
  /** All cases that this part will run. */
  Cases: "cases",
  Begin: "begin",
  End: "end",
  /** Something to read, such as a time. */
  Note: "note",
  /** The page said that the kernel's lock was misused, and no case ran that could be wrong for it. */
  Outside: "outside",
  /** The part came to its end. */
  Over: "over",
} as const
export type Row =
  | { readonly kind: typeof RowKind.Cases; readonly names: readonly string[] }
  | { readonly kind: typeof RowKind.Begin; readonly name: string }
  | ({ readonly kind: typeof RowKind.End } & Result)
  | { readonly kind: typeof RowKind.Note; readonly text: string }
  | { readonly kind: typeof RowKind.Outside; readonly problem: string }
  | { readonly kind: typeof RowKind.Over; readonly version: string }

export interface Result {
  readonly name: string
  readonly ms: number
  /** Nothing when it is right. */
  readonly problem?: string
  /** Why it is known to fail. */
  readonly known?: string
}
