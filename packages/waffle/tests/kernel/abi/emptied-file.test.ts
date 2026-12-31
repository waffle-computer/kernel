/**
 * A long file is emptied in several steps, and others can use the files between two of them. Then the one that a call has begun
 * with may have another name, and its name may mean another file. A call empties one file to its end, and no other one.
 */
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { handlesOf, orphansOf } from "../audit/handles.ts"
import { afterAll, expect, test } from "bun:test"
import { FileActionKind } from "../../../kernel/abi/calls.ts"
import { Access, Guest, Open, rightsOfAccess } from "../../../kernel/abi/wire.ts"
import { Program } from "../compare/program.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { PAGE, PAGE_WORDS } from "../../../kernel/tables/store.ts"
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
/** Longer than any of these takes on a busy machine. One that hangs ends then. */
const HANG_MS = 120_000

const [LOG, NEXT, MOVED] = ["/open/log", "/open/next", "/open/moved"]
const NEXT_BYTES = 5000
const MODE = 0o666
const [PATH_AT, OUT_AT] = [4096, 512]
/** One step looks at so many places for pages that a file needs three, though nearly all are empty here. */
const [MAPS, STEPS] = [40, 3]
const MAP_BYTES = PAGE_WORDS * PAGE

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
  // The core takes the lock once more to let go of the empty file. What somebody has written by then comes after the call.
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
  expect(orphansOf(files, WORKER)).toEqual([])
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
