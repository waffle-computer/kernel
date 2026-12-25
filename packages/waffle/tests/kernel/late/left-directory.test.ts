/** A lookup that waits for a name goes on in the directory where it began, although another thread leaves that one meanwhile. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Stat } from "../../../kernel/abi/wire.ts"
import { type CombinedCalls, P, type Question, ROOT_INO, type Task } from "../core.ts"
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
  rename: ({ calls }, task) => calls.rename(task, AT_CWD, NAME, AT_CWD, "renamed"),
  link: ({ calls }, task) => calls.link(task, AT_CWD, NAME, false, AT_CWD, "linked"),
}

/** A process with two threads whose page can bring names into `/open`. */
function scene(isThreaded: boolean) {
  const world = makeWorld()
  const { calls, files, kernel, seat } = world
  const task = seat.proc
  if (isThreaded) thread({ kernel, task } as Parameters<typeof thread>[0])
  for (const path of [BEFORE, AFTER]) files.awaitNames(path)
  const asked: Question[] = []
  files.questions.tell = (question) => void asked.push(question)
  return { world, calls, task, asked }
}
const kept = ({ kernel }: World, { slot }: Task): number => kernel.proc(slot, P.Uses)
const letGo = (calls: CombinedCalls, task: Task, result: number): number =>
  calls.letGo(task, result)

for (const [name, call] of Object.entries(CALLS))
  test(`${name} finds the name where it began`, () => {
    const { world, calls, task, asked } = scene(true)
    const { files } = world
    expect(letGo(calls, task, call(world, task))).toBe(BLOCK)
    expect(asked.map((question) => question.name)).toEqual([NAME])
    expect(calls.enter(task.home, ROOT_INO, AFTER)).toBe(0)
    files.putNow(`${BEFORE}/${NAME}`, new Uint8Array(3), 0o666)
    files.questions.answer(asked[0]!, 0)
    expect(letGo(calls, task, call(world, task))).toBe(0)
    expect(kept(world, task)).toBe(0)
    expect(calls.getcwd(task)).toBe(AFTER)
  })

test("a call that begins anew after a handler begins where the process is by then", () => {
  const { world, calls, task, asked } = scene(true)
  const { files } = world
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(BLOCK)
  const bringBack = calls.putDown(task, false)
  expect(kept(world, task)).toBe(0)
  calls.enter(task.home, ROOT_INO, AFTER)
  bringBack()
  files.putNow(`${AFTER}/${NAME}`, new Uint8Array(3), 0o666)
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(0)
  expect(asked.length).toBe(1)
})

test("a process with one thread keeps nothing", () => {
  const { world, calls, task } = scene(false)
  expect(letGo(calls, task, CALLS.stat!(world, task))).toBe(BLOCK)
  expect(kept(world, task)).toBe(0)
})
