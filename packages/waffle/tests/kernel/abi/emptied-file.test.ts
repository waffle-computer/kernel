/**
 * A long file is emptied in several steps, and others can use the files between two of them. Then the one that a call has begun
 * with may have another name, and its name may mean another file. A call empties one file to its end, and no other one.
 */
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { closeOrphans } from "../in-typescript.ts"
import { handlesOf, orphansOf } from "../audit/handles.ts"
import "../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { FileActionKind } from "../../../kernel/abi/calls.ts"
import { Access, Guest, Open, rightsOfAccess } from "../../../kernel/abi/wire.ts"
import type { Files } from "../core.ts"
import { Program } from "../compare/program.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import {
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  Errno as StoreErrno,
} from "../../../kernel/tables/files.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { PAGE, PAGE_WORDS, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import {
  answering,
  AT_CWD,
  broken,
  endInterruptedCut,
  makeWorld,
  newWorker,
  OTHER,
  WORKER,
  type World,
} from "../world.ts"

const core = await chooseForFile(afterAll)
/** Of the two builds in Rust only one lets others come between the steps of the kernel. */
const testSteps = test.skipIf(core === Core.RUST)
/** What only TypeScript does, whichever core there is. */
const testInTypeScript = test.skipIf(core !== Core.TYPESCRIPT)
/** Longer than any of these takes on a busy machine. One that hangs ends then. */
const HANG_MS = 120_000

const [LOG, NEXT, MOVED] = ["/open/log", "/open/next", "/open/moved"]
const NEXT_BYTES = 5000
const MODE = 0o666
const [PATH_AT, OUT_AT] = [4096, 512]
/** One step looks at so many places for pages that a file needs three, though nearly all are empty here. */
const [MAPS, STEPS] = [40, 3]
const MAP_BYTES = PAGE_WORDS * PAGE
const LONG = (MAPS - 1) * MAP_BYTES + 1

/** A byte for every page of the file's map. */
function fillMaps(files: Files, handle: number): void {
  for (let map = 0; map < MAPS; map++)
    expect(files.write(handle, new Uint8Array(1), map * MAP_BYTES)).toBe(1)
}

/** Keep a live descriptor so the name can change while we inspect the same inode. */
function opened({ by, seat }: World, path: string): number {
  const fd = by.open(seat.proc, AT_CWD, path, true, 0, Access.WRITE, 0, MODE)
  if (fd < 0) throw new Error(`${path} was not opened: ${fd}`)
  return fd
}
function fillFile(world: World, fd: number): void {
  const program = new Program(world, false)
  for (let map = 0; map < MAPS; map++) {
    expect(program.writeAt(fd, map * MAP_BYTES, 1)).toBe(0)
    expect(program.word()).toBe(1)
  }
}
function facts({ by, seat }: World, fd: number) {
  const seen = by.fstat(seat.proc, fd)
  if (typeof seen === "number") throw new Error(`descriptor ${fd}: ${seen}`)
  return seen
}

/** What another program does, one after the other. */
type Moves = readonly ((world: World) => number)[]
const rename =
  (from: string, to: string) =>
  ({ root }: World) =>
    root.rename(from, to)
const remove = ({ root }: World): number => root.unlink(LOG)
const write = (world: World): number => {
  const fd = opened(world, LOG)
  fillFile(world, fd)
  return world.by.close(world.seat.proc, fd)
}
const MOVES: Readonly<Record<string, Moves>> = {
  "gets another name": [rename(LOG, MOVED)],
  "gets another name, and another file gets its name": [rename(LOG, MOVED), rename(NEXT, LOG)],
  "is replaced by another file": [rename(NEXT, LOG)],
  "is removed": [remove],
  "is removed, and another file gets its name": [remove, rename(NEXT, LOG)],
  "gets another name and its old one again": [rename(LOG, MOVED), rename(MOVED, LOG)],
  "is written to": [write],
  "is written to, and another file gets its name": [write, rename(NEXT, LOG)],
}

/** A descriptor, or -errno. */
type Opens = (world: World) => number
const asProgram =
  (flags: number): Opens =>
  ({ five, guest: { bytes, view } }) => {
    for (let i = 0; i < LOG.length; i++) bytes[PATH_AT + i] = LOG.charCodeAt(i)
    const rights = rightsOfAccess(Access.WRITE)
    const { length } = LOG
    const errno = five.open(AT_CWD, FOLLOW, PATH_AT, length, flags, rights, 0, MODE, OUT_AT)
    return errno === 0 ? view.getInt32(OUT_AT, true) : -errno
  }
/** The descriptor that the next `open` gets. */
function nextFdOf({ kernel, seat: { proc } }: World): number {
  let fd = 0
  while (kernel.file(proc.slot, fd) >= 0) fd++
  return fd
}
/** What `posix_spawn` opens for a child gets a certain descriptor. This is the one that it would get anyway. */
const asAction =
  (oflags: number): Opens =>
  (world) => {
    const { calls, seat } = world
    const { proc } = seat
    const fd = nextFdOf(world)
    const action = { kind: FileActionKind.OPEN, fd, path: LOG, oflags, mode: MODE } as const
    return applyAction(calls, proc, action, new Unfinished(proc.slot))
  }
const HOW: Readonly<Record<string, Opens>> = {
  "open with O_TRUNC": asProgram(Open.TRUNC),
  "open with O_CREAT and O_TRUNC": asProgram(Open.CREAT | Open.TRUNC),
  "a file action with O_TRUNC": asAction(LibcOpen.WRITE | (Open.TRUNC << LibcOpen.OFLAGS_SHIFT)),
}

interface Known {
  readonly handle: number
  readonly ino: number
  readonly size: number
}
/** The two files are there anew. A handle of the test keeps each, so that it can be looked at under any name. */
function prepareComparison(files: Files): readonly [Known, Known] {
  files.actFor(0, 0)
  for (const path of [LOG, NEXT, MOVED]) files.unlink(ROOT_INO, path)
  files.putNow(NEXT, new Uint8Array(NEXT_BYTES), MODE)
  files.putNow(LOG, new Uint8Array(0), MODE)
  const known = [LOG, NEXT].map((path) => files.open(ROOT_INO, path, OpenFlag.WRITE, 0))
  fillMaps(files, known[0]!)
  const held = (handle: number) => ({
    handle,
    ino: files.inodeOf(handle),
    size: files.size(handle),
  })
  return [held(known[0]!), held(known[1]!)]
}
function prepare(world: World): readonly Known[] {
  const { root } = world
  for (const path of [LOG, NEXT, MOVED]) {
    const answer = root.unlink(path)
    if (answer !== 0 && answer !== -StoreErrno.NOENT) throw new Error(`unlink ${path}: ${answer}`)
  }
  root.put(NEXT, new Uint8Array(NEXT_BYTES), MODE)
  root.put(LOG, new Uint8Array(0), MODE)
  const long = opened(world, LOG)
  fillFile(world, long)
  return [long, opened(world, NEXT)].map((handle) => {
    const { ino, size } = facts(world, handle)
    return { handle, ino, size }
  })
}
function release(world: World, known: readonly Known[]): void {
  for (const { handle } of known) expect(world.by.close(world.seat.proc, handle)).toBe(0)
}

/**
 * Does each of `acts` when `world` takes the lock for the time that `turns` has at its place, and `look` before that. Answers how often it
 * took the lock.
 */
function atTurns(
  world: World,
  turns: readonly number[],
  acts: readonly (() => void)[],
  look = (): void => {},
): () => number {
  let taken = 0
  const come = (): void => {
    taken++
    look()
    acts.filter((_, at) => turns[at] === taken).forEach((act) => act())
    world.meanwhile = come
  }
  world.meanwhile = come
  return () => {
    world.meanwhile = undefined
    return taken
  }
}
/** All ways to put `count` moves between the turns, up to one after the last. */
const orders = (count: number, turns: number, first = 1): number[][] =>
  count === 0
    ? [[]]
    : Array.from({ length: turns - first + 1 }, (_, i) => first + i).flatMap((turn) =>
        orders(count - 1, turns, turn).map((rest) => [turn].concat(rest)),
      )
function newScene(isShared = false): { world: World; other: World } {
  const world = makeWorld()
  const { kernel, at, tasks } = world
  const other = newWorker(kernel.memory, at, OTHER, tasks)
  if (!isShared) return { world, other }
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }))
  return { world: world.with({ guest }), other }
}
/** Makes the call with the moves in every order. How many different files it has opened, and in how many turns. */
function inEveryOrder(moves: Moves, opens: Opens, isShared: boolean): Set<string> {
  const { world, other } = newScene(isShared)
  const { five } = world
  release(world, prepare(world))
  const lengths: number[] = []
  const alone = atTurns(world, [], [], () => void lengths.push(other.root.look(LOG).size))
  const first = opens(world)
  const turns = alone()
  // The core in Rust takes the lock once more to let go of the empty file. What somebody has written by then comes after the call.
  const emptyAt = lengths.includes(0) ? lengths.indexOf(0) + 1 : Infinity
  expect(emptyAt).toBeGreaterThanOrEqual(turns)
  five.close(first)
  expect(turns).toBeGreaterThanOrEqual(STEPS)
  const met = new Set<string>()
  for (const order of orders(moves.length, turns)) {
    const known = prepare(world)
    const done = atTurns(
      world,
      order,
      moves.map((move) => () => expect(move(other)).toBe(0)),
    )
    const fd = opens(world)
    done()
    const opened = fd < 0 ? fd : facts(world, fd).ino
    const sizes = known.map(({ handle }) => facts(world, handle).size)
    const isLate = moves.some((move, i) => move === write && order[i]! >= emptyAt)
    const wanted = known.map(({ ino, size }) => (ino === opened && !isLate ? 0 : size))
    expect({ order, opened, sizes }).toEqual({ order, opened, sizes: wanted })
    const which = known.findIndex(({ ino }) => ino === opened)
    if (fd < 0) expect(-fd).toBe(StoreErrno.NOENT)
    else expect(facts(world, fd).size).toBe(isLate && which === 0 ? known[0]!.size : 0)
    met.add(fd < 0 ? "nothing" : (["the long file", "the other file"][which] ?? "a new file"))
    if (fd >= 0) five.close(fd)
    release(world, known)
    expect(broken(world)).toEqual([])
  }
  return met
}
for (const [what, moves] of Object.entries(MOVES))
  for (const [how, opens] of Object.entries(HOW))
    testSteps(
      `${how} empties one file to its end, when it ${what}`,
      () => {
        for (const isShared of [false, true])
          expect(inEveryOrder(moves, opens, isShared)).toContain("the long file")
      },
      HANG_MS,
    )

class Ended extends Error {}
type Call = (world: World) => unknown
/** Whether `call` was over before `steps` steps of it. Otherwise its Worker has ended there, or it goes on with `next`. */
function isOverAfter(
  steps: number,
  { kernel, at, tasks }: Pick<World, "kernel" | "at" | "tasks">,
  call: Call,
  next: (doomed: World) => void = () => {},
): boolean {
  let left = steps
  const step = (): void => {
    if (left-- === 0) throw new Ended()
  }
  const doomed = newWorker(kernel.memory, at, WORKER, tasks, step)
  doomed.files.lock.chaos = step
  try {
    call(doomed)
    return true
  } catch (error) {
    if (!(error instanceof Ended)) throw error
    next(doomed)
    return false
  }
}
/** Another Worker clears up after one that has ended. How long the file is then. */
function sizeAfterwards(judge: World, slot: number, openBefore: number, nextFd: number): number {
  const { files, kernel } = judge
  answering.takeOver(judge, WORKER)
  endInterruptedCut(kernel, slot)
  expect(kernel.proc(slot, P.Cuts)).toBe(0)
  closeOrphans(judge, WORKER)
  expect(broken(judge)).toEqual([])
  const stat = judge.root.look(LOG)
  // What the call has opened by then has a descriptor, or its thread keeps it. Both go with the process.
  const isKept = kernel.proc(slot, P.Uses) !== 0
  const hasDescriptor = kernel.file(slot, nextFd) >= 0
  expect(handlesOf(files).length - openBefore).toBe(isKept || hasDescriptor ? 1 : 0)
  return stat.size
}
/** The Worker ends once at every step. All lengths that the file has afterwards. */
function sizesAtEveryStep(call: Call): Set<number> {
  const { world, other } = newScene()
  const { files, kernel, at } = world
  release(world, prepare(world))
  // A cut can keep the inode between steps. The child exits to release it while its parent inspects the file.
  const slot = world.processes.fork(world.seat.proc.slot)
  const child = { kernel, at, tasks: [makeTask(slot, kernel.proc(slot, P.Pid))] }
  const openBefore = handlesOf(files).length
  const nextFd = nextFdOf(world)
  const before = copyOf(tablesOf(world))
  const sizes = new Set<number>()
  for (let steps = 0; ; steps++) {
    restore(tablesOf(world), before)
    if (isOverAfter(steps, child, call)) return sizes
    sizes.add(sizeAfterwards(other, slot, openBefore, nextFd))
  }
}
testSteps(
  "a Worker that ends while it empties a file leaves the same with open as with truncate",
  () => {
    const truncated = sizesAtEveryStep(({ by, seat }) =>
      by.call(seat.proc, "path_truncate", AT_CWD, LOG, 0),
    )
    expect(truncated.size).toBe(STEPS + 1)
    expect(sizesAtEveryStep(HOW["open with O_TRUNC"]!)).toEqual(truncated)
  },
  HANG_MS,
)

for (const [how, opens] of Object.entries(HOW))
  testInTypeScript(
    `${how} that breaks down while it empties a file leaves no handle in its Worker`,
    () => {
      const { world, other } = newScene()
      prepareComparison(world.files).forEach(({ handle }) => world.files.close(handle))
      const before = copyOf(tablesOf(world))
      let kept = 0
      // As the host does when a call has broken down.
      const tidyUp = ({ kernel, files }: World): void => {
        kernel.abandon()
        kept += orphansOf(files, WORKER).length
        files.closeKept()
      }
      for (let steps = 0; !isOverAfter(steps, world, opens, tidyUp); steps++) {
        const { files } = other
        expect([steps, files.lock.holder, orphansOf(files, WORKER)]).toEqual([steps, 0, []])
        expect(broken(other)).toEqual([])
        restore(tablesOf(world), before)
      }
      expect(kept).toBeGreaterThan(0)
    },
  )

testInTypeScript(
  "a page that finds the lock taken while it opens a file has not begun to empty it",
  () => {
    const { world, other } = newScene()
    const { files } = world
    const flags = OpenFlag.WRITE | OpenFlag.TRUNC
    let isOver = false
    for (let turn = 1; !isOver; turn++) {
      const [long, next] = prepareComparison(files)
      const { lock } = other.files
      const done = atTurns(world, [turn], [() => void lock.take()])
      files.lock.mayPark = false
      let opened = 0
      try {
        opened = files.open(ROOT_INO, LOG, flags, 0)
      } catch (error) {
        expect(error).toBeInstanceOf(LockTaken)
      }
      isOver = done() < turn
      files.lock.mayPark = true
      if (lock.held()) lock.drop()
      expect(files.size(long.handle)).toBe(opened > 0 ? 0 : LONG)
      for (const handle of [long.handle, next.handle, opened].filter((each) => each > 0))
        files.close(handle)
      expect(isOver).toBe(opened > 0)
    }
    expect(broken(world)).toEqual([])
  },
)

const sourceOf = (seed: number): Int32Array => new Int32Array(SOURCE_WORDS).fill(seed)
/** More pages than one step takes away. */
const BROUGHT = new Uint8Array((2 * STEP_PAGES + 10) * PAGE)
const [OLD, NEW, THIRD] = [sourceOf(3), sourceOf(4), sourceOf(5)]
const [NEW_SIZE, THIRD_SIZE, WRITTEN_SIZE] = [7000, 9000, 20]
interface Installed {
  readonly source: Int32Array | undefined
  readonly size: number
}
/**
 * A new version replaces a program of the system that has its contents, and somebody does `act` before one of the steps. All
 * that the file is then. `act` gets the row of the file.
 */
function installedMeanwhile(act: (others: Files, ino: number) => void): Installed[] {
  const world = makeWorld(false, 4 * STEP_PAGES)
  const { kernel, at, tasks, files } = world
  const { files: others } = newWorker(kernel.memory, at, OTHER, tasks)
  const met: Installed[] = []
  let isOver = false
  for (let turn = 1; !isOver; turn++) {
    files.actFor(0, 0)
    for (const path of [LOG, MOVED]) files.unlink(ROOT_INO, path)
    expect(files.imageFile(LOG, OLD, BROUGHT.length)).toBe(0)
    const kept = files.open(ROOT_INO, LOG, OpenFlag.PATH, 0)
    const ino = files.inodeOf(kept)
    expect(files.fillContents(ino, OLD, BROUGHT)).toBe(0)
    others.actFor(0, 0)
    const done = atTurns(world, [turn], [() => act(others, ino)])
    expect(files.imageFile(LOG, NEW, NEW_SIZE)).toBe(0)
    isOver = done() < turn
    met.push({ source: files.sourceOf(ino), size: files.size(kept) })
    files.close(kept)
  }
  expect(broken(world)).toEqual([])
  return met
}
const IS_OLD: Installed = { source: undefined, size: BROUGHT.length }
const IS_NEW: Installed = { source: NEW, size: NEW_SIZE }
const IS_THIRD: Installed = { source: THIRD, size: THIRD_SIZE }
const IS_WRITTEN: Installed = { source: undefined, size: WRITTEN_SIZE }
/** The new version comes in this many steps. Before the first one it is still the old one, and after the last one nobody comes. */
const INSTALL_STEPS = 3
const always = (after: Installed): Installed[] =>
  Array.from({ length: INSTALL_STEPS - 1 }, () => after).concat(IS_NEW)
testInTypeScript(
  "a program of the system that moves while a new version replaces it is one of the two as a whole",
  () => {
    const met = installedMeanwhile((others) =>
      expect(others.rename(ROOT_INO, LOG, ROOT_INO, MOVED)).toBe(0),
    )
    expect(met).toEqual([IS_OLD].concat(always(IS_NEW)))
  },
)
testInTypeScript(
  "a third version that comes while a new one replaces a program of the system stays",
  () => {
    const met = installedMeanwhile((others) =>
      expect(others.imageFile(LOG, THIRD, THIRD_SIZE)).toBe(0),
    )
    expect(met).toEqual([IS_NEW].concat(always(IS_THIRD)))
  },
)
testInTypeScript("what a program writes stays when a new version of the file is on its way", () => {
  const met = installedMeanwhile((others) => {
    const handle = others.open(ROOT_INO, LOG, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
    expect(others.write(handle, new Uint8Array(WRITTEN_SIZE), 0)).toBe(WRITTEN_SIZE)
    others.close(handle)
  })
  expect(met).toEqual([IS_WRITTEN].concat(always(IS_WRITTEN)))
})
testInTypeScript("a new version gets no contents before the old ones are gone", () => {
  const met = installedMeanwhile((others, ino) => {
    const result = others.fillContents(ino, NEW, new Uint8Array(NEW_SIZE))
    expect([0, -StoreErrno.IO]).toContain(result)
  })
  expect(met).toEqual([IS_NEW].concat(always(IS_NEW)))
})
