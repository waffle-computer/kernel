/** A Worker whose page brings files late. */
import { volumesFor } from "../../packages/waffle/tests/kernel/core/volume-calls.ts"
import type { MountOptions } from "../../packages/waffle/kernel/core.ts"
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
    return files.patient(() => volumesFor(host).mount(path, options))
  },
  unmount(path: string) {
    const { files, host } = running()
    return files.patient(() => volumesFor(host).unmount(path))
  },
  giveDir(path: string): Promise<number> {
    const { files } = running()
    return files.patient(() => files.giveDir(path))
  },
})
