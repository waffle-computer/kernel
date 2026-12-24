import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import type { JoinWorkspace } from "../types/tabs.ts"
import { volumeNameOf } from "./life/options.ts"
import { Presence } from "./tabs/presence.ts"
import { surroundingsOf } from "./tabs/surroundings.ts"

export { shareTerminal } from "./tabs/terminals/shared.ts"

/** A workspace has the name of its volume, `filesystem.name`. Throws at once when no volume can have it. */
export const joinWorkspace: JoinWorkspace = (workspace, options) => {
  if (typeof workspace !== "string" || workspace === "")
    throw new VfsErrnoError(Errno.EINVAL, "A workspace id is required to join its presence")
  return new Presence(options, surroundingsOf(volumeNameOf(workspace)))
}
