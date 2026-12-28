/** A Worker whose page brings files late. */
import { type MountOptions, Volumes } from "../../packages/waffle/kernel/core.ts"
import { ops, running } from "../combined/worker.ts"

Object.assign(ops, {
  pend(path: string, source: Int32Array, size: number, mode?: number) {
    const { files } = running()
    return files.patient(() => files.pend(path, source, size, mode))
  },
  awaitNames(path: string) {
    const { files } = running()
    return files.patient(() => files.awaitNames(path))
  },
  mount(path: string, options?: MountOptions) {
    const { files, host } = running()
    return files.patient(() => new Volumes(files, host.core).mount(path, options))
  },
  unmount(path: string) {
    const { files, host } = running()
    return files.patient(() => new Volumes(files, host.core).unmount(path))
  },
  giveDir(path: string): Promise<number> {
    const { files } = running()
    return files.patient(() => files.giveDir(path))
  },
})
