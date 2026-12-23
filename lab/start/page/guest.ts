/** What the start of a page means for every system: an echo that the page has seen, then the first command that is a program. */
export interface Guest {
  readonly meta: Record<string, unknown>
  /** From nothing to the output of `echo READY` from the guest's shell. */
  boot(): Promise<void>
  /** `clear; :` in the guest's shell. Answers what it printed. The `:` keeps the shell from replacing itself. */
  external(): Promise<string>
  /** Whatever the page still does on its own after the first command. */
  settled?(): Promise<unknown>
  marks?(): readonly (readonly [string, number])[]
}
export const EXTERNAL = "clear; :"
