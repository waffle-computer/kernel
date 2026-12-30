/** A Worker whose page brings files late. */
import { volumesFor } from "../../packages/waffle/tests/kernel/core/volume-calls.ts"
import { HOME, USER } from "../../packages/waffle/kernel/tables/layout.ts"
import type { MountOptions } from "../../packages/waffle/kernel/tables/mounts.ts"
import type { RustCore } from "../../packages/waffle/kernel/core.ts"
import { BLOCK } from "../../packages/waffle/kernel/abi/calls.ts"
import { Making, type Order, partsOf } from "../../packages/waffle/kernel/core/making.ts"
import { makePart } from "../../packages/waffle/kernel/core/making-in-rust.ts"
import { Answer } from "../../packages/waffle/kernel/core/shared-numbers.ts"
import { ops, running } from "../combined/worker.ts"

/** The Worker makes one order for the page. It uses its own disk request row, never that of a program. */
function make(core: RustCore, order: Order): Promise<number> {
  const { files } = running()
  const [part] = partsOf([order])
  if (!part) throw new Error(`no order for ${order.path}`)
  const caller = core.caller(HOME)
  const ask = core.kernel.ask_disk_alone
  if (typeof ask !== "function") throw new Error("no disk requests for the Worker")
  let asked = 0
  let waiting: bigint | undefined
  return files.patient(() => {
    if (waiting !== undefined) {
      const ready = core.withoutLock("is_brought_alone", caller, waiting)
      if (ready === undefined) throw new Error("missing disk reply")
      if (ready <= 0) return ready || BLOCK
      waiting = undefined
    }
    const { answer } = makePart(core, part)
    if (answer === Answer.NOT_HERE) throw new Error(`unsupported order for ${order.path}`)
    if (answer !== Answer.NEEDS) return answer
    const ticket: unknown = ask(caller, asked++)
    if (typeof ticket !== "bigint") throw new Error("invalid disk request")
    if (ticket < 0n) return Number(ticket)
    waiting = ticket
    return BLOCK
  })
}

Object.assign(ops, {
  pend(path: string, source: Int32Array, size: number, mode = 0o644) {
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.LATER, path, source, size, mode })
    return files.patient(() => files.pend(path, source, size, mode))
  },
  awaitNames(path: string) {
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.ATTRIBUTES, path, namesCome: true })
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
    const { files, host: { core } } = running()
    if (core) return make(core, { kind: Making.DIRECTORY, path, isNeeded: true, owner: { uid: USER, gid: USER } })
    return files.patient(() => files.giveDir(path))
  },
})
