/** A Worker whose page brings files late. */
import { comparisonFiles } from "../../packages/waffle/tests/kernel/in-typescript.ts"
import { volumesFor } from "../../packages/waffle/tests/kernel/core/volume-calls.ts"
import { USER } from "../../packages/waffle/kernel/tables/layout.ts"
import type { MountOptions } from "../../packages/waffle/kernel/tables/mounts.ts"
import { Making } from "../../packages/waffle/kernel/core/making.ts"
import { make, ops, running } from "../combined/worker.ts"

Object.assign(ops, {
  pend(path: string, source: Int32Array, size: number, mode = 0o644) {
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.LATER, path, source, size, mode })
    return files.patient(() => comparisonFiles(files).pend(path, source, size, mode))
  },
  awaitNames(path: string) {
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.ATTRIBUTES, path, namesCome: true })
    return files.patient(() => comparisonFiles(files).awaitNames(path))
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
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.DIRECTORY, path, isNeeded: true, owner: { uid: USER, gid: USER } })
    return files.patient(() => comparisonFiles(files).giveDir(path))
  },
})
