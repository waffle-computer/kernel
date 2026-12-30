import type { Layout } from "../../../kernel/tables/store.ts"

export interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: Layout
  /** Words relative to the start of the store. */
  readonly w: Int32Array
}
export type Say = (problem: string) => void
export const MOST_PROBLEMS = 20
