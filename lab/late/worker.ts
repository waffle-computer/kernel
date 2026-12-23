/** A Worker whose page brings files late. */
import { ops, running } from "../combined/worker.ts"

Object.assign(ops, {
  giveDir(path: string): Promise<number> {
    const { files } = running()
    return files.patient(() => files.giveDir(path))
  },
})
