/**
 * What whoever knows a folder of the computer has the kernel change. A Worker is stopped at every step of it, see `stopped.ts`. Both cores
 * are asked in the same way.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { FdFlag, FT_FILE } from "../../../kernel/abi/wire.ts"
import type { Core, Where } from "../../../kernel/node/folder/core.ts"
import { CoreInRust, SINGLE } from "../../../kernel/node/folder/in-rust/core.ts"
import { CoreInTypeScript } from "../../../kernel/node/folder/in-typescript/core.ts"
import { Access, FILE_ACCESS } from "../../../kernel/tables/layout.ts"
import type { RustCore } from "../core.ts"
import type { Case } from "./findings.ts"
import { FOLDER, mountOutside, openInFolder } from "./outside.ts"

/** By what the host knows a file, and by which number locks do. */
const [TICKET, NUMBER] = [44, 9] as const
const READS = Access.Read << FILE_ACCESS
const WANTED = { type: FT_FILE, flags: READS, closesWithExec: false } as const
/** The directory that stands for the folder, and what a program has got there last. */
const last = { directory: 0, fd: -1, file: -1 }

const inRust = ({ world: { kernel } }: Hand): RustCore | undefined =>
  kernel.core as RustCore | undefined
function coreOf(h: Hand): Core {
  const core = inRust(h)
  return core ? new CoreInRust(core) : new CoreInTypeScript(h.world.calls)
}
const place = ({ task }: Hand): Where => ({
  slot: task.slot,
  directory: last.directory,
  caller: { uid: 0, gid: 0 },
  umask: 0,
  device: 0,
})
const hasFolder = (h: Hand): void => void (last.directory = mountOutside(h.world.files))
function hasPlace(h: Hand): void {
  hasFolder(h)
  const reserved = coreOf(h).reserve(place(h), TICKET, WANTED)
  if (typeof reserved === "number") throw new Error(`no descriptor: ${reserved}`)
  Object.assign(last, reserved)
}
/** Its flags are changed by whoever knows the folder, once the computer has done its part. */
function appends(h: Hand): number {
  const { task, world } = h
  const core = inRust(h)
  if (!core) return world.calls.setFlags(task, 0, FdFlag.APPEND)
  const held = { ticket: TICKET, type: FT_FILE, flags: READS }
  return new CoreInRust(core).setFlags(task.slot, 0, held, FdFlag.APPEND)
}

/** What only the bridge calls. */
interface LeavesToTypeScript {
  outside_over(caller: number): undefined
}
/** What the host asks about the folder that changes nothing for anybody else. For `borders.ts`, with the core in Rust. */
export const OUTSIDE_CASES: Readonly<Record<string, Case>> = {
  "whoever knows a folder of the computer hears where it is"(f) {
    const h = new Hand(false)
    hasFolder(h)
    f.equal("its path", coreOf(h).pathOf(place(h)), FOLDER)
    f.isWhole(h)
  },
  "a path that has led into a folder of the computer is forgotten when TypeScript makes the call"(
    f,
  ) {
    const h = new Hand(false)
    hasFolder(h)
    const rust = inRust(h)!
    const { slot } = h.task
    const leads = (): boolean => new CoreInRust(rust).arrivedAt(slot, SINGLE) !== undefined
    h.stat(`${FOLDER}/a`)
    f.isTrue("the path leads there", leads())
    const { outside_over: over } = rust.kernel as unknown as LeavesToTypeScript
    over(rust.caller(slot))
    f.isTrue("nobody takes the next call for one there", !leads())
    f.isWhole(h)
  },
}

export const OUTSIDE_STOPS: Readonly<Record<string, Stop>> = {
  "reserve a descriptor for a file in a folder of the computer": {
    prepare: hasFolder,
    call: (h) => coreOf(h).reserve(place(h), TICKET, WANTED),
  },
  "say that the computer has opened a file in its folder": {
    prepare: hasPlace,
    call: (h) => coreOf(h).opened(h.task.slot, last.file, TICKET, NUMBER),
  },
  "take the descriptor back for a file that the computer doesn't open": {
    prepare: hasPlace,
    call: (h) => coreOf(h).takeBack(h.task.slot, last.fd, TICKET),
    several: true,
  },
  "work in a directory of a folder of the computer": {
    prepare: hasFolder,
    call: (h) => coreOf(h).workIn(place(h), TICKET),
  },
  "keep a program in a folder of the computer": {
    prepare: hasFolder,
    call: (h) => coreOf(h).keep(place(h), TICKET),
  },
  "write a file in a folder of the computer at the end from now on": {
    prepare(h) {
      hasFolder(h)
      openInFolder(h.world, last.directory, { fd: 0, ticket: TICKET, number: NUMBER })
    },
    call: appends,
  },
}
