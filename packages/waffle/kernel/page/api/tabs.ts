/** Several tabs with one workspace: one has the files and runs the programs, the others look on. `kernel/tabs/` has what is built. */
import type { joinWorkspace as JoinWorkspace } from "../../../vfs/ownership/presence.ts"
import type { shareTerminal as ShareTerminal } from "../../../vfs/ownership/terminal-share.ts"
import { notBuilt } from "./not-built.ts"

export const joinWorkspace: typeof JoinWorkspace = notBuilt("joinWorkspace")
export const shareTerminal: typeof ShareTerminal = notBuilt("shareTerminal")
