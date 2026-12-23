/** Terminals that the page holds, and that a command or a person uses. `kernel/terminals/screen.ts` has what is built. */
import type { Runtime } from "../../../runtime.ts"
import { notBuilt } from "./not-built.ts"
import type { Page } from "./page.ts"

export type TerminalsApi = Pick<Runtime, "openTerminal">

export function terminalsOf(_page: Page): TerminalsApi {
  return { openTerminal: notBuilt("openTerminal") }
}
