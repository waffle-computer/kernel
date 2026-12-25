/**
 * What `stopped.ts` tries with the last use of a file that goes with it: nothing names it any more, or its names have left memory. The
 * call that closes it only puts it on a list, and what the file has is freed after that, in steps.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { freeSlot } from "../../../kernel/core-ts/files/src/shared/changes.ts"
import { DentryField, InodeField } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { bucketOf } from "../../../kernel/core-ts/files/src/shared/name-hash.ts"
import { Signal, THREAD_OVER } from "../core.ts"
import { OTHER } from "../world.ts"
import { chdir, kill, link, makeFarApart, mkdir, rmdir } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"
import { as } from "./stopped-sockets.ts"

const FILE = "/open/a"
const PLACE = "/open/place"

/** The next descriptor is the last use of a file that nothing names. */
export function hasDeleted(h: Hand, path = FILE, flags = 0): void {
  if (h.open(path, { flags }) < 0) throw new Error(`no file: ${path}`)
  h.unlink(path)
}
/** The same for a file whose pages lie so far apart that one step doesn't get to all of them. */
export function hasLongDeleted(h: Hand): void {
  makeFarApart(h, FILE)
  hasDeleted(h)
}
/** The only name in `directory` leaves memory, as when the disk Worker needs its place. */
function forgetName(h: Hand, directory: string): void {
  const { w, at } = h.world.files
  const parent = h.look(directory).ino
  const row = at.inode + parent * InodeField.WORDS
  const name = w[row + InodeField.FIRST]!
  const entry = at.dentry + name * DentryField.WORDS
  let before = bucketOf(at, w[entry + DentryField.HASH]!, parent)
  while (w[before] !== name)
    before = at.dentry + w[before]! * DentryField.WORDS + DentryField.BUCKET_NEXT
  w[before] = w[entry + DentryField.BUCKET_NEXT]!
  w[at.inode + w[entry + DentryField.CHILD]! * InodeField.WORDS + InodeField.NAMED]!--
  w[row + InodeField.FIRST] = w[row + InodeField.LAST] = 0
  w[row + InodeField.ABSENT] = 1
  freeSlot(w, at, name)
}
/** The first descriptor is the last use of a file that has a name only on the disk, if there is one. */
function hasForgotten(h: Hand): void {
  mkdir(h, PLACE)
  link(h, FILE, `${PLACE}/other`)
  if (h.durable) forgetName(h, PLACE)
  hasDeleted(h)
}
/** The process that a signal ends right where somebody sends it: its first thread has left, and the other one has not begun. */
const doomed = { pid: 0 }
function hasDoomed(h: Hand): void {
  const task = childOf(h, h.task, OTHER)
  as(h, task, () => hasDeleted(h))
  thread(h, task, false)
  h.world.kernel.end(task.slot, THREAD_OVER)
  doomed.pid = task.pid
}
export const LAST_CLOSES: Readonly<Record<string, Stop>> = {
  "close the last of a deleted file that takes several steps": {
    prepare: hasLongDeleted,
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "close the last of a file whose names are on the disk": {
    prepare: hasForgotten,
    call: (h) => h.world.five.close(0),
  },
  "begin a program that a deleted file is closed for": {
    prepare: (h) => hasDeleted(h, FILE, Open.CLOEXEC),
    call: (h) => h.world.kernel.prepareExec(h.task.slot),
    several: true,
  },
  "chdir out of a directory that is gone": {
    prepare: (h) => {
      mkdir(h, PLACE)
      chdir(h, PLACE)
      rmdir(h, PLACE)
    },
    call: (h) => h.world.calls.chdir(h.task, "/home"),
    several: true,
  },
  "a signal ends whoever has the last use of a deleted file": {
    prepare: hasDoomed,
    call: (h) => kill(h, doomed.pid, Signal.INT),
    wakes: true,
    several: true,
  },
}
