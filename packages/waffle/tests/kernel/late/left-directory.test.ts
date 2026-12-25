/** A lookup that waits for a name goes on in the directory where it began, although another thread leaves that one meanwhile. */
import { expect, spyOn, test } from "bun:test"
import { BLOCK, Stat } from "../../../kernel/abi/calls.ts"
import {
  type CombinedCalls,
  NONE,
  P,
  type Question,
  ROOT_INO,
  StoreErrno,
  type Task,
  THREAD_OVER,
} from "../core.ts"
import { AT_CWD, makeWorld, type World } from "../world.ts"
import { thread } from "../compare/case.ts"

const BEFORE = "/open"
const AFTER = "/list"
const NAME = "coming"
const PATH_AT = 1024
const OUT = 2048

const stat = new Stat()
/** Each needs `coming`, and leaves something at the path or answers 0. */
const CALLS: Readonly<Record<string, (world: World, task: Task) => number>> = {
  open: ({ five, guest }) => {
    const { written } = new TextEncoder().encodeInto(
      NAME,
      guest.bytes.subarray(PATH_AT, PATH_AT + NAME.length),
    )
    return five.open(AT_CWD, 1, PATH_AT, written, 0, 2, 0, 0, OUT)
  },
  stat: ({ calls }, task) => calls.stat(task, AT_CWD, NAME, true, stat),
  access: ({ calls }, task) => calls.access(task, AT_CWD, NAME, 0, true),
  link: ({ calls }, task) => calls.link(task, AT_CWD, NAME, false, AT_CWD, "linked"),
}

type PathCall = (world: World, task: Task, path: (name: string) => string) => number
const PATHS: Readonly<Record<string, (name: string) => string>> = {
  "a relative": (name) => name,
  "an absolute": (name) => `${BEFORE}/${name}`,
}

/** A process with two threads whose page can bring names into `/open`. */
function scene(isThreaded: boolean) {
  const world = makeWorld()
  const { calls, files, kernel, seat } = world
  const task = seat.proc
  const other = isThreaded ? thread({ kernel, task } as Parameters<typeof thread>[0]) : NONE
  for (const path of [BEFORE, AFTER]) files.awaitNames(path)
  const asked: Question[] = []
  files.questions.tell = (question) => void asked.push(question)
  return { world, calls, task, asked, other }
}
const kept = ({ kernel }: World, { slot }: Task): number => kernel.proc(slot, P.Uses)
const letGo = (calls: CombinedCalls, task: Task, result: number): number =>
  calls.letGo(task, result)

const ways = Object.entries(CALLS).flatMap(([name, call]) =>
  [false, true].map((endsToo) => ({ name, call, endsToo })),
)
for (const { name, call, endsToo } of ways)
  test(`${name} finds the name where it began, after the other thread has left${endsToo ? " and ended" : ""}`, async () => {
    const { world, calls, task, asked, other } = scene(true)
    const { files, kernel } = world
    expect(letGo(calls, task, call(world, task))).toBe(BLOCK)
    expect(asked.map((question) => question.name)).toEqual([NAME])
    expect(calls.enter(task.home, ROOT_INO, AFTER)).toBe(0)
    if (endsToo) kernel.end(other, THREAD_OVER)
    expect(kernel.hasThreads(task.slot)).toBe(!endsToo)
    await files.put(`${BEFORE}/${NAME}`, new Uint8Array(3), 0o666)
    files.questions.answer(asked[0]!, 0)
    expect(letGo(calls, task, call(world, task))).toBe(0)
    expect(asked.length).toBe(1)
    expect(kept(world, task)).toBe(0)
    expect(calls.getcwd(task)).toBe(AFTER)
  })

/** How often a call that need not wait takes the lock: only for what it changes. */
const TURNS: Readonly<Record<string, readonly [turns: number, call: PathCall]>> = {
  stat: [0, ({ calls }, task, path) => calls.stat(task, AT_CWD, path(NAME), true, stat)],
  access: [0, ({ calls }, task, path) => calls.access(task, AT_CWD, path(NAME), 0, true)],
  mkdir: [1, ({ calls }, task, path) => calls.mkdir(task, AT_CWD, path("made"), 0o777)],
  link: [
    1,
    ({ calls }, task, path) => calls.link(task, AT_CWD, path(NAME), false, AT_CWD, path("linked")),
  ],
  rename: [
    1,
    ({ calls }, task, path) => calls.rename(task, AT_CWD, path(NAME), AT_CWD, path("renamed")),
  ],
}
for (const [name, [turns, call]] of Object.entries(TURNS))
  for (const [way, path] of Object.entries(PATHS))
    test(`with threads, ${name} with ${way} path needs the lock ${turns} times in all when it need not wait`, async () => {
      const { world, calls, task } = scene(true)
      await world.files.put(`${BEFORE}/${NAME}`, new Uint8Array(3), 0o666)
      // The tables of the processes and the files have one lock, and each a way to it.
      const taken = [world.kernel.mutex, world.files.lock].map((lock) => spyOn(lock, "noteWork"))
      expect(letGo(calls, task, call(world, task, path))).toBe(0)
      expect(taken.reduce((sum, { mock }) => sum + mock.calls.length, 0)).toBe(turns)
    })

test("a call that waits begins in the new directory when the other thread leaves the old one before it is kept", async () => {
  const { world, calls, task, asked } = scene(true)
  const { files } = world
  files.questions.tell = (question) => {
    asked.push(question)
    if (asked.length === 1) calls.enter(task.home, ROOT_INO, AFTER)
  }
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(BLOCK)
  expect(kept(world, task)).toBe(0)
  await files.put(`${AFTER}/${NAME}`, new Uint8Array(3), 0o666)
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(0)
  expect(kept(world, task)).toBe(0)
})

test("a call that begins anew after a handler begins where the process is by then", async () => {
  const { world, calls, task, asked } = scene(true)
  const { files } = world
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(BLOCK)
  const bringBack = calls.putDown(task, false)
  expect(kept(world, task)).toBe(0)
  calls.enter(task.home, ROOT_INO, AFTER)
  bringBack()
  await files.put(`${AFTER}/${NAME}`, new Uint8Array(3), 0o666)
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(0)
  expect(asked.length).toBe(1)
})

test("a process with one thread keeps nothing", () => {
  const { world, calls, task } = scene(false)
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(BLOCK)
  expect(kept(world, task)).toBe(0)
})

for (const isThreaded of [false, true])
  test(`the number that stands for the working directory is no descriptor, ${isThreaded ? "also" : "not"} with threads`, () => {
    const { world, calls, task } = scene(isThreaded)
    const seen: string[] = []
    const see = (name: string): boolean => seen.push(name) > 0
    const answers = [
      calls.fstat(task, AT_CWD, stat),
      calls.list(task, AT_CWD, 0, see as Parameters<CombinedCalls["list"]>[3]),
    ].map((answer) => letGo(calls, task, answer))
    expect(answers).toEqual([-StoreErrno.BADF, -StoreErrno.BADF])
    expect(seen).toEqual([])
    expect(kept(world, task)).toBe(0)
  })

/** A call that has moved some bytes goes on after a handler only in what it began with. */
for (const isLeft of [false, true])
  test(`after a handler, a call that has done some of its work ${isLeft ? "has no directory once the process has left it" : "still has its directory"}`, () => {
    const { world, calls, task } = scene(true)
    const before = calls.keepCwd(task)
    const bringBack = calls.putDown(task, true)
    if (isLeft) calls.enter(task.home, ROOT_INO, AFTER)
    bringBack()
    expect(calls.keptCwd(task)).toBe(isLeft ? 0 : before)
    letGo(calls, task, 0)
    expect(kept(world, task)).toBe(0)
  })
