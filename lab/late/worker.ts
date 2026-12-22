/** A Worker whose page brings files late. A page of its own needs a folder with all of these, see `ENTRIES` in `combined/browsers.ts`. */
import { ops, running } from "../combined/worker.ts"

Object.assign(ops, {
  giveDir: async (path: string): Promise<void> => running().files.giveDir(path),
})
