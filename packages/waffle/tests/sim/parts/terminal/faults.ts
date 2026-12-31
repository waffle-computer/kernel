import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { TerminalProperty } from "./properties.ts"

/** Beside the core. The page draws what the terminal prints. */
export const terminalHostFaults = [
  fault(
    "page-asks-who-is-left-after-its-last-look",
    TerminalProperty.SCREEN,
    Source.PAGE_SCREEN,
    "      if (isLast) return undefined\n",
    "      if (this.isLast || this.screens.terminals.isLeft(this.terminal)) return undefined\n",
  ),
]
