/**
 * A long file is emptied in several steps, and others can use the files between two of them. Then the one that a call has begun
 * with may have another name, and its name may mean another file. A call empties one file to its end, and no other one.
 */
import "../../../kernel/core-install.ts"
import { expect, test } from "bun:test"
import { Access, Open, rightsOfAccess } from "../../../kernel/abi/wire.ts"
import {
  type Files,
  FOLLOW,
  LockTaken,
  newStat,
  OpenFlag,
  PAGE,
  PAGE_WORDS,
  ROOT_INO,
  SOURCE_WORDS,
  STEP_PAGES,
  StoreErrno,
  truncatePath,
} from "../core.ts"
import {
  AT_CWD,
  broken,
  copyOf,
  makeWorld,
  newWorker,
  OTHER,
  restore,
  tablesOf,
  WORKER,
  type World,
} from "../world.ts"

const [LOG, NEXT, MOVED] = ["/open/log", "/open/next", "/open/moved"]
const NEXT_BYTES = 5000
const MODE = 0o666
const [PATH_AT, OUT_AT] = [4096, 512]
/** One step looks at so many places for pages that a file needs three, though nearly all are empty here. */
const [MAPS, STEPS] = [40, 3]
const MAP_BYTES = PAGE_WORDS * PAGE
const LONG = (MAPS - 1) * MAP_BYTES + 1

/** What another program does, one after the other. */
type Moves = readonly ((files: Files) => number)[]
const rename = (from: string, to: string) => (files: Files) =>
  files.rename(ROOT_INO, from, ROOT_INO, to)
const remove = (files: Files): number => files.unlink(ROOT_INO, LOG)
const MOVES: Readonly<Record<string, Moves>> = {
  "gets another name": [rename(LOG, MOVED)],
  "gets another name, and another file gets its name": [rename(LOG, MOVED), rename(NEXT, LOG)],
  "is replaced by another file": [rename(NEXT, LOG)],
  "is removed": [remove],
  "is removed, and another file gets its name": [remove, rename(NEXT, LOG)],
  "gets another name and its old one again": [rename(LOG, MOVED), rename(MOVED, LOG)],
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
const asAction =
  (flags: number): Opens =>
  ({ calls, seat }) =>
    calls.open(seat.proc, AT_CWD, LOG, true, flags, Access.WRITE, 0, MODE)
const HOW: Readonly<Record<string, Opens>> = {
  "open with O_TRUNC": asProgram(Open.TRUNC),
  "open with O_CREAT and O_TRUNC": asProgram(Open.CREAT | Open.TRUNC),
  "a file action with O_TRUNC": asAction(Open.TRUNC),
}

interface Known {
  readonly handle: number
  readonly ino: number
  readonly size: number
}
/** The two files are there anew. A handle of the test keeps each, so that it can be looked at under any name. */
function prepare(files: Files): readonly Known[] {
  files.actFor(0, 0)
  for (const path of [LOG, NEXT, MOVED]) files.unlink(ROOT_INO, path)
  files.putNow(NEXT, new Uint8Array(NEXT_BYTES), MODE)
  files.putNow(LOG, new Uint8Array(1), MODE)
  const known = [LOG, NEXT].map((path) => files.open(ROOT_INO, path, OpenFlag.WRITE, 0))
  for (let map = 1; map < MAPS; map++)
    expect(files.write(known[0]!, new Uint8Array(1), map * MAP_BYTES)).toBe(1)
  return known.map((handle) => ({
    handle,
    ino: files.inodeOf(handle),
    size: files.size(handle),
  }))
}
/** Does each of `acts` when `files` takes the lock for the time that `turns` has at its place. Answers how often it took the lock. */
function atTurns(
  files: World["files"],
  turns: readonly number[],
  acts: readonly (() => void)[],
): () => number {
  let taken = 0
  const come = (): void => {
    taken++
    acts.filter((_, at) => turns[at] === taken).forEach((act) => act())
    files.meanwhile = come
  }
  files.meanwhile = come
  return () => {
    files.meanwhile = undefined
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
  const { kernel, at, tasks, guest } = world
  if (isShared) guest.bind(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }))
  return { world, other: newWorker(kernel.memory, at, OTHER, tasks) }
}
function handleOf({ kernel, seat: { proc } }: World, fd: number): number {
  return kernel.handleOf(kernel.file(proc.slot, fd))
}

/** Makes the call with the moves in every order. How many different files it has opened, and in how many turns. */
function inEveryOrder(moves: Moves, opens: Opens, isShared: boolean): Set<string> {
  const { world, other } = newScene(isShared)
  const { files, five } = world
  prepare(files).forEach(({ handle }) => files.close(handle))
  const alone = atTurns(files, [], [])
  const first = opens(world)
  const turns = alone()
  five.close(first)
  expect(turns).toBe(STEPS)
  const met = new Set<string>()
  for (const order of orders(moves.length, turns)) {
    const known = prepare(files)
    other.files.actFor(0, 0)
    const done = atTurns(
      files,
      order,
      moves.map((move) => () => expect(move(other.files)).toBe(0)),
    )
    const fd = opens(world)
    done()
    const opened = fd < 0 ? fd : files.inodeOf(handleOf(world, fd))
    const sizes = known.map(({ handle }) => files.size(handle))
    const wanted = known.map(({ ino, size }) => (ino === opened ? 0 : size))
    expect({ order, opened, sizes }).toEqual({ order, opened, sizes: wanted })
    const which = known.findIndex(({ ino }) => ino === opened)
    if (fd < 0) expect(-fd).toBe(StoreErrno.NOENT)
    else expect(files.size(handleOf(world, fd))).toBe(0)
    met.add(fd < 0 ? "nothing" : (["the long file", "the other file"][which] ?? "a new file"))
    if (fd >= 0) five.close(fd)
    for (const { handle } of known) files.close(handle)
    expect(broken(world)).toEqual([])
  }
  return met
}
for (const [what, moves] of Object.entries(MOVES))
  for (const [how, opens] of Object.entries(HOW))
    test(`${how} empties one file to its end, when it ${what}`, () => {
      for (const isShared of [false, true])
        expect(inEveryOrder(moves, opens, isShared)).toContain("the long file")
    })

class Ended extends Error {}
type Call = (world: World) => unknown
/** Whether `call` was over before `steps` steps of it. Otherwise its Worker has ended there. */
function isOverAfter(steps: number, { kernel, at, tasks }: World, call: Call): boolean {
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
    return false
  }
}
/** Another Worker clears up after one that has ended. How long the file is then. */
function sizeAfterwards(judge: World, openBefore: number): number {
  const { files } = judge
  if (files.lock.takeOver(WORKER + 1)) {
    files.mend()
    files.lock.drop()
  }
  for (const handle of files.orphansOf(WORKER)) expect(files.close(handle)).toBe(0)
  expect(broken(judge)).toEqual([])
  const stat = newStat()
  files.actFor(0, 0)
  expect(files.stat(ROOT_INO, LOG, true, stat)).toBe(0)
  // There is a descriptor only when all is done, and it goes with its process.
  const more = files.handles().length - openBefore
  expect(more === 0 || (more === 1 && stat.size === 0)).toBe(true)
  return stat.size
}
/** The Worker ends once at every step. All lengths that the file has afterwards. */
function sizesAtEveryStep(call: Call): Set<number> {
  const { world, other } = newScene()
  const { files } = world
  prepare(files).forEach(({ handle }) => files.close(handle))
  const openBefore = files.handles().length
  const before = copyOf(tablesOf(world))
  const sizes = new Set<number>()
  for (let steps = 0; ; steps++) {
    restore(tablesOf(world), before)
    if (isOverAfter(steps, world, call)) return sizes
    sizes.add(sizeAfterwards(other, openBefore))
  }
}
test("a Worker that ends while it empties a file leaves the same with open as with truncate", () => {
  const truncated = sizesAtEveryStep(({ calls, seat }) =>
    truncatePath(calls, seat.proc, AT_CWD, LOG, 0),
  )
  expect(truncated.size).toBe(STEPS + 1)
  expect(sizesAtEveryStep(HOW["open with O_TRUNC"]!)).toEqual(truncated)
})

test("a page that finds the lock taken while it opens a file has not begun to empty it", () => {
  const { world, other } = newScene()
  const { files } = world
  const flags = OpenFlag.WRITE | OpenFlag.TRUNC
  let isOver = false
  for (let turn = 1; !isOver; turn++) {
    const [long, next] = prepare(files) as [Known, Known]
    const { lock } = other.files
    const done = atTurns(files, [turn], [() => void lock.take()])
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
})

const sourceOf = (seed: number): Int32Array => new Int32Array(SOURCE_WORDS).fill(seed)
/** More pages than one step takes away. */
const BROUGHT = new Uint8Array((2 * STEP_PAGES + 10) * PAGE)
const [OLD, NEW] = [sourceOf(3), sourceOf(4)]
const NEW_SIZE = 7000
test("a program of the system that moves while a new version replaces it is one of the two as a whole", () => {
  const world = makeWorld(false, 4 * STEP_PAGES)
  const { kernel, at, tasks, files } = world
  const { files: others } = newWorker(kernel.memory, at, OTHER, tasks)
  const met = new Set<string>()
  let isOver = false
  for (let turn = 1; !isOver; turn++) {
    files.actFor(0, 0)
    for (const path of [LOG, MOVED]) files.unlink(ROOT_INO, path)
    expect(files.imageFile(LOG, OLD, BROUGHT.length)).toBe(0)
    const kept = files.open(ROOT_INO, LOG, OpenFlag.PATH, 0)
    const ino = files.inodeOf(kept)
    expect(files.fillContents(ino, OLD, BROUGHT)).toBe(0)
    others.actFor(0, 0)
    const done = atTurns(files, [turn], [() => expect(rename(LOG, MOVED)(others)).toBe(0)])
    expect(files.imageFile(LOG, NEW, NEW_SIZE)).toBe(0)
    isOver = done() < turn
    const source = files.sourceOf(ino)
    if (source) expect(source).toEqual(NEW)
    expect(files.size(kept)).toBe(source ? NEW_SIZE : BROUGHT.length)
    met.add(source ? "new" : "old")
    files.close(kept)
  }
  expect(met).toEqual(new Set(["old", "new"]))
  expect(broken(world)).toEqual([])
})
