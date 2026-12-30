/**
 * What becomes of a file in a folder of the computer that nobody has any more. The host has a descriptor of it, and has to hear so: after
 * the lock is given back, however the file is closed, and also when the Worker that closes it ends at any step. Until then its row is not
 * free, and nobody takes that for a mistake.
 */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { countsOf } from "../audit/counts.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { EBADF, EDQUOT, EIO } from "../../../kernel/abi/wire.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { CoreInRust } from "../../../kernel/node/folder/in-rust/core.ts"
import {
  F,
  FD_CLOEXEC,
  FILE_BASE,
  PAGE_OWNER,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { MAX_FILES, type RustCore } from "../core.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { GONE, newWorker, OTHER, USERS, type World, WORKER } from "../world.ts"
import type { Case, Findings } from "./findings.ts"
import { addKind, mountOutside, openInFolder, told, withKind } from "./outside.ts"
import { chdir } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"
import { as } from "./stopped-sockets.ts"
import { watch } from "./version.ts"
import { auditKernel } from "../audit/kernel.ts"

/** By what the host knows the files: the two that the caller has open, and the directory in which it works. */
const [FIRST, SECOND, PLACE] = [11, 22, 33] as const
const ALL: readonly number[] = [FIRST, SECOND, PLACE]
/** By which locks know a file there. */
const NUMBER = 9
/** No Worker has this number, and neither does the page. */
const NOBODY = PAGE_OWNER + 1
/** What the host can say when it closes a file, and what the program hears. No errno has the last of these numbers. */
const SAID = [
  [0, 0],
  [-EDQUOT, -EDQUOT],
  [-1000, -EIO],
] as const
withKind()

/** The first two descriptors of the caller are in the folder, and so is its directory. */
function isInFolder(h: Hand, fdFlags = 0): void {
  const { world } = h
  const folder = mountOutside(world)
  openInFolder(world, folder, { ticket: PLACE })
  openInFolder(world, folder, { fd: 0, ticket: FIRST, fdFlags })
  openInFolder(world, folder, { fd: 1, ticket: SECOND, fdFlags })
}
/** The same with something else as the next descriptor. */
function hasAnother(h: Hand): void {
  isInFolder(h)
  h.open("/etc")
}
const ELSE = 2
/** Another process that is there. */
const child = { slot: 0, pid: 0 }
const childIsInFolder =
  (worker: number, fdFlags = 0) =>
  (h: Hand): void => {
    const task = childOf(h, h.task, worker)
    as(h, task, () => isInFolder(h, fdFlags))
    Object.assign(child, { slot: task.slot, pid: task.pid })
  }
/** A signal ends it right where somebody sends it: its first thread has left, and the other one has not begun. */
function childIsDoomed(h: Hand): void {
  childIsInFolder(OTHER)(h)
  thread(h, makeTask(child.slot, child.pid), false)
  h.world.processes.end(child.slot, THREAD_OVER)
}
/** Taking over from a lost Worker makes these steps, and between them somebody else may have the lock. */
function bury(core: HostCalls, gone: number): void {
  core.bury(gone)
  while (core.reapStep()) {}
}

/** A case for `rust-loads` only. */
export const IS_FREE_MEANWHILE =
  "whoever buries a Worker leaves a row alone that a living one makes free meanwhile"

/** What closes the last use of a file. */
interface Way {
  prepare(h: Hand): void
  close(h: Hand, core: HostCalls): unknown
  /** Of these files the host hears. */
  readonly hears: readonly number[]
  /** So many others are open after that. */
  readonly opens?: number
}
const WAYS: Readonly<Record<string, Way>> = {
  close: { prepare: isInFolder, close: (h, core) => core.close(h.task.slot, 0), hears: [FIRST] },
  dup2: {
    prepare: hasAnother,
    close: (h, core) => core.dup(h.task.slot, ELSE, 0, true, false),
    hears: [FIRST],
  },
  chdir: { prepare: isInFolder, close: (h) => chdir(h, "/home"), hears: [PLACE], opens: 1 },
  exec: {
    prepare: (h) => isInFolder(h, FD_CLOEXEC),
    close: (h, core) => core.prepareExec(h.task.slot),
    hears: [FIRST, SECOND],
  },
  exit: {
    prepare: childIsInFolder(OTHER),
    close: (_, core) => core.end(child.slot, 0),
    hears: ALL,
  },
  "a signal": {
    prepare: childIsDoomed,
    close: (h, core) => core.kill(h.task.slot, child.pid, Signal.INT),
    hears: ALL,
  },
  "the end of everybody": {
    prepare: childIsDoomed,
    close: (_, core) => core.endEverybody(),
    hears: ALL,
  },
  "the burial of a Worker": {
    prepare: childIsInFolder(GONE),
    close: (_, core) => bury(core, GONE),
    hears: ALL,
  },
}

/** The rows of files in the folder, those that somebody has and those of which the host has not heard yet. */
function rowsOf(kernel: TableOwner): { readonly open: number; readonly untold: number } {
  let [open, untold] = [0, 0]
  for (let file = 0; file < MAX_FILES; file++) {
    if (kernel.fileWord(file, F.Kind) !== Kind.FOLDER) continue
    if (kernel.fileWord(file, F.Refs) === 0) untold++
    else open++
  }
  return { open, untold }
}
const inOrder = (tickets: readonly number[]): string => tickets.toSorted((a, b) => a - b).join()
/** Everything that is right while the host hears of a file. */
function isRight(f: Findings, what: string, kernel: TableOwner): void {
  f.equal(`who has the lock ${what}`, kernel.mutex.holder, 0)
  f.equal(`the tables ${what}`, auditKernel(kernel).join("; "), "")
}
const interrupted = new Error("cut short while the host hears of a file")
const halfWay = (): never => {
  throw interrupted
}
/**
 * Makes a call in a Worker in which JavaScript is cut short each time that the host hears of a file, also when the call is tidied up. The
 * files stay closed, and the host has not heard of them.
 */
function tellsHalfWay({ kernel }: Hand["world"], call: (core: HostCalls) => void): void {
  addKind(kernel, halfWay)
  let isCut = false
  try {
    call(kernel.core!)
  } catch (error) {
    if (error !== interrupted) throw error
    isCut = true
  }
  if (!isCut) throw new Error("the host has heard of everything")
}
/**
 * Both open files are closed in one call, and that is cut short. A second call of the same Worker would be cut short before it closes
 * anything, because it tells of the first file as soon as it gives the lock back.
 */
const closesBoth = (world: Hand["world"], slot: number): void =>
  tellsHalfWay(world, (core) => core.prepareExec(slot))
/** One Worker has closed the first file, and another one the second. The host has heard of neither. */
interface Both {
  readonly h: Hand
  readonly living: World
  /** The row of the first one, which the living Worker makes free. */
  readonly row: number
}
function bothClosed(): Both {
  const h = new Hand(false)
  const { kernel, at, tasks } = h.world
  const { slot } = h.task
  isInFolder(h)
  const row = kernel.file(slot, 0)
  const living = newWorker(kernel.memory, at, OTHER, tasks)
  tellsHalfWay(living, (core) => core.close(slot, 0))
  tellsHalfWay(newWorker(kernel.memory, at, GONE, tasks), (core) => core.close(slot, 1))
  return { h, living, row }
}
/** Before a Worker loads a word of the row for the `nth` time, `act` is done. Only `rust-loads` waits for that. */
function beforeLoad(row: number, nth: number, act: () => void): typeof watch.stores {
  const first = FILE_BASE + row * F.WORDS
  let loads = 0
  return () => (_, address) => {
    const word = (address >> 2) - first
    if (word >= 0 && word < F.WORDS && loads++ === nth) act()
  }
}
/**
 * Buries a Worker, and before the `nth` load of that row the living one is through with telling the host. Answers false when it is never
 * loaded so often.
 */
function buriesBeside(f: Findings, nth: number): boolean {
  const { h, living, row } = bothClosed()
  const { kernel, at, tasks } = h.world
  const heard: number[] = []
  const hear = (ticket: number): void => void heard.push(ticket)
  addKind(living.kernel, hear)
  let isThrough = false
  watch.stores = beforeLoad(row, nth, () => {
    isThrough = true
    living.kernel.core!.abandon()
  })
  const buries = newWorker(kernel.memory, at, WORKER, tasks)
  watch.stores = undefined
  addKind(buries.kernel, hear)
  bury(buries.kernel.core!, GONE)
  if (!isThrough) return false
  const what = `after a burial, with the row free before load ${nth}`
  f.equal(`what the host hears ${what}`, inOrder(heard), inOrder([FIRST, SECOND]))
  f.equal(`files that nobody has ${what}`, rowsOf(kernel).untold, 0)
  isRight(f, what, kernel)
  return true
}
/** The same for a look at the tables from TypeScript, after the `nth` time that it loads what kind of file the row has. */
type Look = (kernel: TableOwner, afterKind: (file: number) => void) => string
function looksBeside(nth: number, look: Look): string | undefined {
  const { h, living, row } = bothClosed()
  const { kernel } = h.world
  addKind(living.kernel, () => {})
  let loads = 0
  const afterKind = (file: number): void => {
    if (file === row && loads++ === nth) living.kernel.core!.abandon()
  }
  const seen = look(kernel, afterKind)
  if (loads <= nth) return undefined
  if (rowsOf(kernel).untold !== 1) throw new Error("the living Worker did not free its row")
  return seen
}
/** For `borders.ts`. */
export const TOLD_CASES: Readonly<Record<string, Case>> = {
  "whatever closes the last use of a file in a folder of the computer, the host hears of it once and without the lock"(
    f,
  ) {
    for (const [name, { prepare, close, hears, opens = 0 }] of Object.entries(WAYS)) {
      const h = new Hand(false)
      const { kernel } = h.world
      prepare(h)
      const after = countsOf(kernel).files - hears.length + opens
      const heard: number[] = []
      addKind(kernel, (ticket) => {
        heard.push(ticket)
        const what = `when the host hears of ${ticket}, after ${name}`
        isRight(f, what, kernel)
        f.isTrue(`its row is not free ${what}`, rowsOf(kernel).untold > 0)
        f.equal(`open files ${what}`, countsOf(kernel).files, after)
      })
      close(h, kernel.core!)
      f.equal(`what the host hears after ${name}`, inOrder(heard), inOrder(hears))
      const { open, untold } = rowsOf(kernel)
      f.equal(`files that are left after ${name}`, open, ALL.length - hears.length)
      f.equal(`files that nobody has after ${name}`, untold, 0)
      f.isWhole(h)
    }
  },
  "a program hears what the host says about the file that it closes, and whoever puts another one there doesn't"(
    f,
  ) {
    for (const [said, heard] of SAID) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { slot } = h.task
      hasAnother(h)
      const core = kernel.core!
      kernel.onClosedInFolder = () => said
      f.equal(`close when the host says ${said}`, core.close(slot, 0), heard)
      f.equal(`close it again after ${said}`, core.close(slot, 0), -EBADF)
      f.equal(`dup2 when the host says ${said}`, core.dup(slot, ELSE, 1, true, false), 1)
      f.isWhole(h)
    }
  },
  "a call that is cut short while the host hears of its files tells of them again"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    isInFolder(h, FD_CLOEXEC)
    const heard: number[] = []
    addKind(kernel, (ticket) => {
      heard.push(ticket)
      isRight(f, `when the host hears for the ${heard.length}. time`, kernel)
      if (heard.length === 1) halfWay()
    })
    let isCut = false
    try {
      kernel.core!.prepareExec(h.task.slot)
    } catch (error) {
      if (error !== interrupted) throw error
      isCut = true
    }
    f.isTrue("the call is cut short", isCut)
    f.equal("times that the host hears", heard.length, 3)
    f.equal("the files of which it hears", inOrder(Array.from(new Set(heard))), "11,22")
    f.equal("files that nobody has", rowsOf(kernel).untold, 0)
    f.isWhole(h)
  },
  "whoever buries a Worker tells of what that one has closed, and not of what a living one is about to tell"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel, at, tasks } = h.world
    const { slot } = h.task
    isInFolder(h)
    const row = kernel.file(slot, 0)
    const living = newWorker(kernel.memory, at, OTHER, tasks)
    const gone = newWorker(kernel.memory, at, GONE, tasks)
    tellsHalfWay(living, (core) => core.close(slot, 0))
    tellsHalfWay(gone, (core) => core.close(slot, 1))
    isRight(f, "when both are about to tell", kernel)
    kernel.core!.condemn(GONE)
    isRight(f, "when one of them is dead and not buried yet", kernel)
    const heard: number[] = []
    const hear = (ticket: number): void => void heard.push(ticket)
    addKind(kernel, hear)
    bury(kernel.core!, GONE)
    f.equal("what the host hears from the burial", heard.join(), String(SECOND))
    isRight(f, "after the burial", kernel)
    f.equal("files that the living one has still to tell of", rowsOf(kernel).untold, 1)
    const teller = FILE_BASE + row * F.WORDS + F.Own
    const before = kernel.words[teller]!
    kernel.words[teller] = ~NOBODY
    f.isTrue("a file of which nobody would tell is a mistake", auditKernel(kernel).length > 0)
    kernel.words[teller] = before
    addKind(living.kernel, hear)
    living.kernel.core!.abandon()
    f.equal("what the host hears in all", heard.join(), [SECOND, FIRST].join())
    f.equal("files that nobody has", rowsOf(kernel).untold, 0)
    f.isWhole(h)
  },
  "a file that somebody has closed stays closed when the computer has opened it only then"(f) {
    const { h, living, row } = bothClosed()
    const { kernel } = h.world
    new CoreInRust(kernel.core as RustCore).opened(h.task.slot, row, FIRST, NUMBER)
    isRight(f, "when it is open", kernel)
    const heard: number[] = []
    addKind(living.kernel, (ticket) => void heard.push(ticket))
    living.kernel.core!.abandon()
    f.equal("what the host hears", heard.join(), String(FIRST))
    f.equal("files that the other Worker has still to tell of", rowsOf(kernel).untold, 1)
  },
  "whoever buries a Worker that was burying another one tells of what that one has taken over"(f) {
    const h = new Hand(false)
    const { kernel, at, tasks } = h.world
    isInFolder(h, FD_CLOEXEC)
    const gone = newWorker(kernel.memory, at, GONE, tasks)
    const buries = newWorker(kernel.memory, at, OTHER, tasks)
    closesBoth(gone, h.task.slot)
    f.equal("files that are closed and not told of", rowsOf(kernel).untold, 2)
    tellsHalfWay(buries, (core) => core.bury(GONE))
    // Nobody looks after the first one any more.
    isRight(f, "when the one that buries is about to tell", kernel)
    const heard: number[] = []
    addKind(kernel, (ticket) => void heard.push(ticket))
    bury(kernel.core!, OTHER)
    f.equal("what the host hears", inOrder(heard), inOrder([FIRST, SECOND]))
    f.equal("files that nobody has", rowsOf(kernel).untold, 0)
    f.isWhole(h)
  },
  [IS_FREE_MEANWHILE](f) {
    let loads = 0
    while (buriesBeside(f, loads)) loads++
    f.isTrue("a burial looks at the row", loads > 0)
  },
  "a look at the tables finds nothing wrong when the row of a closed file is free in the middle of it"(
    f,
  ) {
    // Both descriptors are closed. Each user still has a working directory.
    const looks: readonly [name: string, look: Look, expected: string][] = [
      ["audit", (kernel, afterKind) => auditKernel(kernel, { afterKind }).join("; "), ""],
      [
        "counts",
        (kernel, afterKind) => String(countsOf(kernel, afterKind).files),
        String(USERS.length),
      ],
    ]
    for (const [name, look, right] of looks) {
      f.equal(
        `${name}, before the row is free`,
        look(bothClosed().h.world.kernel, () => {}),
        right,
      )
      let nth = 0
      for (let seen = looksBeside(nth, look); seen !== undefined; seen = looksBeside(++nth, look))
        f.equal(`${name}, with the row free after load ${nth}`, seen, right)
      f.isTrue(`${name} looks at the row`, nth > 0)
    }
  },
}

/** What `stopped.ts` tries in a call that closes the last use of such files. */
export const TOLD_STOPS: Readonly<Record<string, Stop>> = {
  "close the last of a file in a folder of the computer": {
    prepare: isInFolder,
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "dup onto the last of a file in a folder of the computer": {
    prepare: hasAnother,
    call: (h) => h.world.five.dup(ELSE, 0, DupFlag.EXACT),
    several: true,
  },
  "chdir out of a folder of the computer": {
    prepare: isInFolder,
    call: (h) => chdir(h, "/home"),
    several: true,
  },
  "begin a program that files in a folder of the computer are closed for": {
    prepare: (h) => isInFolder(h, FD_CLOEXEC),
    call: (h) => h.world.programs.prepareExec(h.task.slot),
    several: true,
  },
}

const STATUS = 7 << 8
/**
 * Once the Worker is buried, nobody has any of the files any more, and the host has heard of each. It hears once more only of the one of
 * which the Worker was just telling.
 */
function allTold({ world: { kernel } }: Hand): readonly string[] {
  const unheard = ALL.filter((ticket) => !told.includes(ticket))
  const { open, untold } = rowsOf(kernel)
  const wrong = unheard.map((ticket) => `the host doesn't hear of the file ${ticket}`)
  if (told.length > ALL.length + 1) wrong.push(`the host hears of ${told.join()}`)
  return open + untold === 0 ? wrong : wrong.concat(`${open + untold} files are left`)
}
/** What the host has heard before is about another try. */
const heardAnew =
  (call: (h: Hand) => unknown) =>
  (h: Hand): unknown => {
    told.length = 0
    return call(h)
  }
/** That Worker has closed two of the files, and the host has not heard of them. In TypeScript it hears so in the same change. */
function childHasClosed(h: Hand): void {
  childIsInFolder(GONE, FD_CLOEXEC)(h)
  const { kernel, at, tasks } = h.world
  closesBoth(newWorker(kernel.memory, at, GONE, tasks), child.slot)
  if (rowsOf(kernel).untold !== 2) throw new Error("the files aren't closed")
}
/** The same for a Worker that is buried after it was stopped in that call. */
export const TOLD_ENDS = {
  "exit with files in a folder of the computer": {
    prepare: isInFolder,
    call: heardAnew((h) => h.world.processes.end(h.task.slot, STATUS)),
    status: STATUS,
    afterwards: allTold,
  },
  "close a file in a folder of the computer, and be lost": {
    prepare: isInFolder,
    call: heardAnew((h) => h.world.five.close(0)),
    afterwards: allTold,
  },
  "bury a Worker with files in a folder of the computer, and be lost": {
    prepare: childIsInFolder(GONE),
    call: heardAnew((h) => h.world.kernel.recover(GONE)),
    gone: GONE,
    afterwards: allTold,
  },
  "bury a Worker that has closed files in a folder of the computer, and be lost": {
    prepare: childHasClosed,
    call: heardAnew((h) => h.world.kernel.recover(GONE)),
    gone: GONE,
    afterwards: allTold,
  },
} as const
