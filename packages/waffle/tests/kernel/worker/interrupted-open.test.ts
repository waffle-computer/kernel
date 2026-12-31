/**
 * An `open` that empties a long file takes several steps, and it can end between them or in the middle of one: its Worker is gone, or
 * its program breaks down and the Worker goes on. Then the file is as one of the steps has left it, every other file is whole, and
 * whoever calls next finds neither the lock taken nor a file that is still open for the call before.
 */
import { afterAll, expect, test } from "bun:test"
import { FileActionKind } from "../../../kernel/abi/calls.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { newSeat } from "../../../kernel/abi/placement.ts"
import { Access, Open, rightsOfAccess } from "../../../kernel/abi/wire.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { FileType, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, InodeField, PAGE, PAGE_WORDS } from "../../../kernel/tables/store.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { handlesOf, orphansOf } from "../audit/handles.ts"
import { copyInto, copyOf, restore, tablesOf } from "../compared-tables.ts"
import { ActsAs } from "../core.ts"
import { Core } from "../core/builds.ts"
import { TimedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { OwnPage } from "../core/own-page.ts"
import { buildWithSteps } from "../core/stepped.ts"
import { answering, chooseCore } from "../core/version.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { AT_CWD, broken, makeWorld, newWorker, OTHER, WORKER, type World } from "../world.ts"

const core = await chooseForFile(afterAll)
const testInRust = test.skipIf(core === Core.TYPESCRIPT)
const steps = buildWithSteps(core)
/** Everybody but the one that stops runs on the build that was asked for. Only the build with pauses can stop at each step. */
const withSteps = test.skipIf(steps === undefined)
const selected = { ...answering }
if (steps !== undefined) await chooseCore(steps, coreFile)
const stepped = { ...answering }
Object.assign(answering, selected)

const [LOG, NEXT, MADE] = ["/open/log", "/open/next", "/open/made"]
const NEXT_BYTES = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff)
const MODE = 0o666
const [PATH_AT, OUT_AT] = [4096, 512]
/** One step looks at so many places for pages that a file needs several, though nearly all are empty here. */
const MAPS = 40
const MAP_BYTES = PAGE_WORDS * PAGE

/** A descriptor, or -errno. */
type Opens = (world: World) => number
const asProgram =
  (flags: number): Opens =>
  ({ five, guest: { bytes, view } }) => {
    for (let i = 0; i < LOG.length; i++) bytes[PATH_AT + i] = LOG.charCodeAt(i)
    const rights = rightsOfAccess(Access.WRITE)
    const errno = five.open(AT_CWD, FOLLOW, PATH_AT, LOG.length, flags, rights, 0, MODE, OUT_AT)
    return errno === 0 ? view.getInt32(OUT_AT, true) : -errno
  }
/** What `posix_spawn` opens for a child, at the first descriptor. */
const asAction: Opens = ({ calls, seat: { proc } }) => {
  const oflags = LibcOpen.WRITE | (Open.TRUNC << LibcOpen.OFLAGS_SHIFT)
  const action = { kind: FileActionKind.OPEN, fd: 0, path: LOG, oflags, mode: MODE } as const
  return applyAction(calls, proc, action, new Unfinished(proc.slot))
}
const HOW: Readonly<Record<string, Opens>> = {
  "open with O_TRUNC": asProgram(Open.TRUNC),
  "open with O_CREAT and O_TRUNC": asProgram(Open.CREAT | Open.TRUNC),
  "a file action with O_TRUNC": asAction,
}

type Known = ReturnType<World["root"]["look"]>
interface Scene {
  readonly world: World
  readonly long: Known
  readonly next: Known
  /** How many pages were free before there was the long file. */
  readonly free: number
}
/** A byte in each map of the file. */
function lengthen({ by, tasks: [root] }: World): void {
  const fd = by.open(root!, AT_CWD, LOG, true, 0, Access.WRITE, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  for (let map = 0; map < MAPS; map++) {
    expect(by.seek(root!, fd, map * MAP_BYTES, 0)).toBe(map * MAP_BYTES)
    expect(by.write(root!, fd, Uint8Array.of(1))).toBe(1)
  }
  expect(by.close(root!, fd)).toBe(0)
}
/** The long file has a byte in each of its maps, and the next one is a short one with bytes of its own. */
function newScene(): Scene {
  const world = makeWorld()
  const { root, store } = world
  root.put(NEXT, NEXT_BYTES, MODE)
  const free = store[Head.PAGES_LEFT]!
  root.put(LOG, new Uint8Array(0), MODE)
  lengthen(world)
  const [long, next] = [root.look(LOG), root.look(NEXT)]
  expect(long.size).toBe((MAPS - 1) * MAP_BYTES + 1)
  expect(store[Head.PAGES_LEFT]).toBeLessThan(free)
  return { world, long, next, free }
}
/** A program that has no file open yet. */
function newProgram({ processes, kernel, tasks }: World): Task {
  const slot = processes.fork(tasks[0]!.slot)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}
/** Another program in the same Worker, which has the Worker's core and all that this has noted. */
const nextIn = (world: World, task: Task): World => world.with({ seat: newSeat(task) })
/** Another Worker, on the build that was asked for. */
const judgeOf = ({ kernel: { memory }, at, tasks }: World): World =>
  newWorker(memory, at, OTHER, tasks)
const timed = ({ kernel }: World): TimedCore => {
  if (kernel.core instanceof TimedCore) return kernel.core
  throw new Error("no clock for the steps")
}

/** All lengths that the file has between two steps of the call, from the first to the last one. */
function lengthsOnTheWay(world: World, judge: World, call: Opens): readonly number[] {
  const lengths: number[] = []
  timed(world).beforeTime = () => void lengths.push(judge.root.look(LOG).size)
  expect(call(world)).toBe(0)
  timed(world).beforeTime = undefined
  return lengths.concat(judge.root.look(LOG).size)
}

class Ended extends Error {}
const Fate = { GONE: "its Worker is gone", BROKEN: "its program breaks down" } as const
type Fate = (typeof Fate)[keyof typeof Fate]
interface Stopped {
  /** Another Worker, which has seen nothing of the call. */
  readonly judge: World
  /** Whoever makes the next call: the Worker of the call when that goes on. */
  readonly other: World
}
/** Makes the call again and again, and ends it one step later each time. Answers how many steps it has. */
function endAtEachStep(
  world: World,
  task: Task,
  fate: Fate,
  call: (doomed: World) => unknown,
  look: (stopped: Stopped, step: number) => void,
): number {
  const judge = judgeOf(world)
  const live = tablesOf(world)
  const [before, relic] = [copyOf(live), copyOf(live)]
  const { kernel, at, tasks } = world
  for (let step = 0; ; step++) {
    restore(live, before)
    let left = step
    const end = (): void => {
      if (left-- !== 0) return
      copyInto(relic, live)
      throw new Ended()
    }
    const worker = newWorker(kernel.memory, at, WORKER, tasks, end, undefined, undefined, stepped)
    const doomed = nextIn(worker, task)
    if (!isEnded(() => call(doomed))) return step
    if (fate === Fate.BROKEN) {
      doomed.kernel.core!.abandon()
      expectFree(judge)
      look({ judge, other: doomed }, step)
      continue
    }
    // What the exception has tidied up on its way isn't tidied up for a Worker that is gone.
    copyInto(live, relic)
    // It takes over from the one that had the lock, and says how long that one's list was.
    const listed = judge.lockHolder === WORKER + 1 ? judge.store[Head.UNDO] : undefined
    expect(judge.kernel.core!.takeOver(WORKER)).toBe(listed)
    expectFree(judge)
    look({ judge, other: judge }, step)
  }
}
/** Comes before any other call, which would wait for the lock for ever. */
const expectFree = ({ lockHolder }: World): void => expect(lockHolder).toBe(0)
function isEnded(call: () => unknown): boolean {
  try {
    call()
    return false
  } catch (error) {
    if (error instanceof Ended) return true
    throw error
  }
}
const openCount = ({ files }: World): number => handlesOf(files).length
/** How many open handles the row of the long file counts. */
const opensOf = (world: World): number =>
  world.store[world.at.inode + world.rowOf(LOG) * InodeField.WORDS + InodeField.OPENS]!
/** The byte that the last map of the file has, or 0 without any. */
function lastByte({ by, tasks: [root] }: World, size: number): number {
  const into = new Uint8Array(1)
  const fd = by.open(root!, AT_CWD, LOG, true, 0, Access.READ, 0, 0)
  const last = Math.floor(size / MAP_BYTES) * MAP_BYTES
  expect(by.seek(root!, fd, last, 0)).toBe(last)
  const count = by.read(root!, fd, into)
  expect(count).toBe(size === 0 ? 0 : 1)
  expect(by.close(root!, fd)).toBe(0)
  return into[0]!
}

for (const [how, call] of Object.entries(HOW))
  for (const fate of Object.values(Fate))
    withSteps(
      `${how} ends at any step because ${fate}: the file is as a step left it, and nobody keeps it`,
      () => {
        const told = newScene()
        const lengths = lengthsOnTheWay(
          nextIn(told.world, newProgram(told.world)),
          judgeOf(told.world),
          call,
        )
        const { world, long, next, free } = newScene()
        const task = newProgram(world)
        const count = openCount(world)
        const seen: number[] = []
        const steps = endAtEachStep(world, task, fate, call, ({ judge, other }, step) => {
          const { ino, size } = judge.root.look(LOG)
          if (seen.at(-1) !== size) seen.push(size)
          expect([step, broken(judge), ino]).toEqual([step, [], long.ino])
          expect(orphansOf(judge.files, WORKER)).toEqual([])
          expect(lastByte(judge, size)).toBe(size === 0 ? 0 : 1)
          expect(judge.root.look(NEXT)).toEqual(next)
          expect(judge.root.read(NEXT)).toEqual(NEXT_BYTES)
          // Before anything was cut the program has nothing open. After that it has at most the one file.
          expect(openCount(judge) - count).toBeWithin(0, size === long.size ? 1 : 2)

          judge.processes.end(task.slot, 0)
          expect([openCount(judge), opensOf(judge)]).toEqual([count, 0])
          const following = nextIn(other, newProgram(judge))
          const { proc } = following.seat
          expect(call(following)).toBe(0)
          expect(judge.by.fstat(proc, 0)).toMatchObject({ ino: long.ino, size: 0 })
          expect([openCount(judge), opensOf(judge)]).toEqual([count + 1, 1])
          expect(judge.kernel.proc(proc.slot, P.Uses)).toBe(0)
          // Whoever still had it open would keep its pages.
          judge.root.unlink(LOG)
          expect(judge.by.close(proc, 0)).toBe(0)
          expect([openCount(judge), judge.store[Head.PAGES_LEFT]]).toEqual([count, free])
          expect(broken(judge)).toEqual([])
        })
        expect(steps).toBeGreaterThan(lengths.length)
        // It got shorter and shorter, through every length that it has between the steps when nothing ends the call.
        expect(seen).toEqual(Array.from(new Set(lengths)))
      },
      ALL_STEPS_HANG_MS,
    )

testInRust(
  "a child has nothing open from the long files that its file actions have emptied",
  () => {
    const { world, long } = newScene()
    const task = newProgram(world)
    const count = openCount(world)
    // A thread has room to keep two files. Each action puts the file at the same descriptor, and so closes the one before it.
    for (let times = 0; times < 3; times++) {
      if (times > 0) lengthen(world)
      expect(world.root.look(LOG).size).toBe(long.size)
      expect(HOW["a file action with O_TRUNC"]!(nextIn(world, task))).toBe(0)
      expect(openCount(world)).toBe(count + 1)
    }
    world.processes.end(task.slot, 0)
    expect([openCount(world), opensOf(world), broken(world)]).toEqual([count, 0, []])
  },
)

for (const fate of Object.values(Fate))
  withSteps(
    `a new directory ends at any step because ${fate}: it is there or not, and the next call has only its own path`,
    () => {
      const world = makeWorld()
      world.root.put(NEXT, NEXT_BYTES, MODE)
      const task = newProgram(world)
      const make = ({ by, seat: { proc } }: World): number => by.mkdir(proc, AT_CWD, MADE, MODE)
      const count = openCount(world)
      const found: boolean[] = []
      const steps = endAtEachStep(world, task, fate, make, ({ judge, other }, step) => {
        const isMade = judge.root.isThere(MADE)
        found.push(isMade)
        expect([step, broken(judge)]).toEqual([step, []])
        const following = nextIn(other, newProgram(judge))
        const { proc } = following.seat
        const fd = following.by.open(proc, AT_CWD, NEXT, true, 0, Access.READ, 0, 0)
        expect(fd).toBe(0)
        const into = new Uint8Array(NEXT_BYTES.length + 1)
        expect(judge.by.read(proc, fd, into)).toBe(NEXT_BYTES.length)
        expect(into.subarray(0, NEXT_BYTES.length)).toEqual(NEXT_BYTES)
        expect(judge.by.close(proc, fd)).toBe(0)
        expect(make(following)).toBe(isMade ? -Errno.EXIST : 0)
        expect(judge.root.stat(MADE)).toMatchObject({ type: FileType.DIR, nlink: 2 })
        expect([openCount(judge), broken(judge)]).toEqual([count, []])
      })
      expect(steps).toBeGreaterThan(1)
      // From one step on it is there.
      expect(found).toEqual(found.toSorted((a, b) => Number(a) - Number(b)))
      expect(new Set(found)).toEqual(new Set([false, true]))
    },
    ALL_STEPS_HANG_MS,
  )

const BESIDE = { acts: ActsAs.Itself }
const TO_EMPTY = OpenFlag.WRITE | OpenFlag.TRUNC
/** The page opens the file to empty it, and another Worker takes the lock before this step of that, when there is one. */
function openWhileBusy(busy: number) {
  const { world, long } = newScene()
  const page = new OwnPage(world)
  // The process of the page is made with its first call.
  expect(page.factsOf(LOG).size).toBe(long.size)
  const count = openCount(world)
  const lock = new LockKeeper({ memory: world.kernel.memory, at: world.at }, OTHER)
  const clock = page.core.forNotes
  if (!(clock instanceof TimedCore)) throw new Error("no clock for the page")
  let step = 0
  clock.beforeTime = () => {
    if (++step === busy) lock.take()
  }
  const open = (): number | undefined => page.rust.open(LOG, TO_EMPTY, 0, BESIDE)
  let handle: number | undefined
  let isRefused = false
  try {
    handle = open()
  } catch (error) {
    if (!(error instanceof LockTaken)) throw error
    isRefused = true
  }
  clock.beforeTime = undefined
  if (step >= busy) lock.drop()
  return { world, long, page, count, open, handle, isRefused, steps: step }
}

testInRust(
  "the page finds the lock taken: its open cuts nothing, keeps nothing, and works later",
  () => {
    const { world, long, page, count, open, handle, isRefused } = openWhileBusy(1)
    expect(isRefused).toBe(true)
    expect([handle, openCount(world), opensOf(world)]).toEqual([undefined, count, 0])
    expect(world.root.look(LOG)).toEqual(long)
    expect(lastByte(world, long.size)).toBe(1)
    expect(broken(world)).toEqual([])

    const later = open()
    expect(later).toBeGreaterThan(0)
    expect(world.root.look(LOG)).toMatchObject({ ino: long.ino, size: 0 })
    expect([openCount(world), opensOf(world)]).toEqual([count + 1, 1])
    expect(page.rust.close(later!)).toBe(0)
    expect([openCount(world), opensOf(world), broken(world)]).toEqual([count, 0, []])
  },
)

testInRust("an open of the page has emptied the file before anybody else gets the lock", () => {
  const { world, page, count, handle, isRefused, steps } = openWhileBusy(2)
  // So the other Worker never came to take the lock.
  expect([steps, isRefused]).toEqual([1, false])
  expect(handle).toBeGreaterThan(0)
  expect(world.root.look(LOG).size).toBe(0)
  expect([openCount(world), opensOf(world)]).toEqual([count + 1, 1])
  expect(page.rust.close(handle!)).toBe(0)
  expect([openCount(world), opensOf(world), broken(world)]).toEqual([count, 0, []])
})
