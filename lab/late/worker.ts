/** A Worker whose page brings files late. */
import { comparisonFiles } from "../../packages/waffle/tests/kernel/in-typescript.ts"
import { volumesFor } from "../../packages/waffle/tests/kernel/core/volume-calls.ts"
import { USER } from "../../packages/waffle/kernel/tables/layout.ts"
import type { MountOptions } from "../../packages/waffle/kernel/tables/mounts.ts"
import { Making, type Order } from "../../packages/waffle/kernel/core/making.ts"
import { LoadField, LoadState } from "../../packages/waffle/kernel/tables/store.ts"
import { make, ops, ownRequest, running } from "../combined/worker.ts"

const isDirectory = (path: string): Order => ({ kind: Making.DIRECTORY, path, isNeeded: true, owner: { uid: USER, gid: USER } })
/** Puts `errno` into the first answer of the disk Worker, which has brought everything. So whoever loses it and asks again gets on. */
function refuseOnce(errno: number): () => void {
  const { w } = running().files
  const row = ownRequest()
  let isRefused = false
  return () => {
    if (isRefused || Atomics.load(w, row + LoadField.STATE) !== LoadState.DONE) return
    isRefused = true
    w[row + LoadField.ERRNO] = -errno
  }
}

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
    if (core) return make(core, isDirectory(path))
    return files.patient(() => comparisonFiles(files).giveDir(path))
  },
  /** The same, and the disk refuses the first thing that this needs. */
  giveDirRefused(path: string, errno: number): Promise<number> {
    const { files, host: { core } } = running()
    const refuse = refuseOnce(errno)
    if (core) return make(core, isDirectory(path), refuse)
    return files.patient(() => {
      refuse()
      return comparisonFiles(files).giveDir(path)
    })
  },
})
