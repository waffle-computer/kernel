/**
 * What whoever knows a folder of the computer has the kernel change. A Worker is stopped at every step of it, see `stopped.ts`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { FdFlag, FT_FILE } from "../../../kernel/abi/wire.ts"
import type { Where } from "../../../kernel/node/folder/core.ts"
import { CoreInRust } from "../../../kernel/node/folder/in-rust/core.ts"
import { Access, Errno, FILE_ACCESS } from "../../../kernel/tables/layout.ts"
import type { Case } from "./findings.ts"
import { FOLDER, mountOutside, openInFolder } from "./outside.ts"
import { sweep } from "./volume-calls.ts"

/** By what the host knows a file, and by which number locks do. */
const [TICKET, NUMBER] = [44, 9] as const
const READS = Access.Read << FILE_ACCESS
const WANTED = { type: FT_FILE, flags: READS, closesWithExec: false } as const
/** The directory that stands for the folder, and what a program has got there last. */
const last = { directory: 0, fd: -1, file: -1 }

const coreOf = ({ world }: Hand): CoreInRust => new CoreInRust(world.calls.core)
const place = ({ task }: Hand): Where => ({
  slot: task.slot,
  directory: last.directory,
  caller: { uid: 0, gid: 0 },
  umask: 0,
  device: 0,
})
const hasFolder = (h: Hand): void => void (last.directory = mountOutside(h.world))
function hasPlace(h: Hand): void {
  hasFolder(h)
  const reserved = coreOf(h).reserve(place(h), TICKET, WANTED)
  if (typeof reserved === "number") throw new Error(`no descriptor: ${reserved}`)
  Object.assign(last, reserved)
}
/** Its flags are changed by whoever knows the folder, once the computer has done its part. */
function appends(h: Hand): number {
  const held = { ticket: TICKET, type: FT_FILE, flags: READS }
  return coreOf(h).setFlags(h.task.slot, 0, held, FdFlag.APPEND)
}

/** What the host asks about the folder that changes nothing for anybody else. For `borders.ts`. */
export const OUTSIDE_CASES: Readonly<Record<string, Case>> = {
  "whoever knows a folder of the computer hears where it is"(f) {
    const h = new Hand(false)
    hasFolder(h)
    f.equal("its path", coreOf(h).pathOf(place(h)), FOLDER)
    f.isWhole(h)
  },
  // The host asks the computer between the walk and the change, and the page can unmount the folder then.
  "nobody opens a file in a folder that was unmounted since the walk"(f) {
    const h = new Hand(false)
    hasFolder(h)
    const { core } = h.world.calls
    f.equal("unmount", core.unmount(FOLDER), 0)
    f.equal("a descriptor", coreOf(h).reserve(place(h), TICKET, WANTED), -Errno.NOENT)
    f.equal("where the process works", coreOf(h).workIn(place(h), TICKET), -Errno.NOENT)
    f.equal("a program", coreOf(h).keep(place(h), TICKET), -Errno.NOENT)
    sweep(core)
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
