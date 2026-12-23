/** Several tabs with one workspace: one has the files and runs the programs, the others look on. `kernel/tabs/` has what is built. */
import type { JoinWorkspace, ShareTerminal } from "../types/tabs.ts"
import { notBuilt } from "./not-built.ts"

export const joinWorkspace: JoinWorkspace = notBuilt("joinWorkspace")
export const shareTerminal: ShareTerminal = notBuilt("shareTerminal")
