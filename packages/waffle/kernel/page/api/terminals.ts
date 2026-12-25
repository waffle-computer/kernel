/** Terminals that the page holds, and that a command or a person uses. */
import type { Runtime } from "../../../runtime.ts"
import type { Page } from "./page.ts"
import { HeldTerminal } from "./terminals/held.ts"
import { sizeOf } from "./terminals/size.ts"

export type TerminalsApi = Pick<Runtime, "openTerminal">

export function terminalsOf(page: Page): TerminalsApi {
  return {
    openTerminal: (options) => {
      page.ending.mustGoOn()
      const size = sizeOf(options)
      page.use.start()
      return new HeldTerminal(page, size).handle
    },
  }
}
