/** Which graphics session a program has that got the number of an ended one. Real tables and the page's own process. No program runs. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { GraphicsSession } from "../../../browser/display/owner.ts"
import { EBADF, ENODEV, EPIPE } from "../../../kernel/abi/wire.ts"
import {
  type Answer,
  Ask,
  type GraphicsRequest,
  type Question,
} from "../../../kernel/graphics/messages.ts"
import { Questions } from "../../../kernel/graphics/questions.ts"
import type { Program, StartPlan } from "../../../kernel/page/own/process.ts"
import { mockDomEnvironment } from "../../fixtures/display/mock-display.ts"
import { G, NONE, P, ProcState } from "../../../kernel/tables/layout.ts"
import { openPage } from "../page/api/streams/page-process.ts"
import { workerOn } from "../page/beside.ts"
import { endProcess, forkProcess, setProcessWord } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { CONNECTION_BYTES, pageWith } from "./page-half.ts"

await chooseForFile(afterAll)

const WORKER = 6
const PLAN: StartPlan = {
  path: "/bin/none",
  argv: ["none"],
  env: {},
  cwd: "/",
  descriptors: [NONE, NONE, NONE],
}
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function world(budget = CONNECTION_BYTES) {
  mockDomEnvironment(cleanups)
  const { kernel, process, stop } = await openPage()
  cleanups.push(stop)
  const beside = workerOn(kernel.memory, kernel.at, WORKER, [])
  const { desk, owner } = pageWith(budget, undefined, beside)
  cleanups.push(() => owner.dispose())
  const runs = (slot: number): number => {
    setProcessWord(kernel, slot, P.Worker, WORKER)
    setProcessWord(kernel, slot, P.State, ProcState.Running)
    return slot
  }
  const start = async (session?: GraphicsSession): Promise<Program> => {
    const program = (await process.start(PLAN, new AbortController().signal))!
    if (session) desk.allow(session, program)
    runs(kernel.find(program.pid))
    return program
  }
  const end = (slot: number): void => endProcess(beside.kernel, slot, 0)
  /** What the Worker has sent, in its order. The page gets it when a test says so. */
  const sent: GraphicsRequest[] = []
  const worker = new Questions((message) => void sent.push(message))
  const callerOf = ({ pid }: Program) => ({ pid, slot: kernel.find(pid) })
  return {
    newSession: () => owner.display.createGraphicsSession(() => {}),
    start,
    /** Nobody of it is left, and the page has not heard of that. The next program gets its number. */
    async gone(session: GraphicsSession, use = (_program: Program): void => {}): Promise<Program> {
      const program = await start(session)
      use(program)
      const first = kernel.find(program.pid)
      const child = runs(forkProcess(beside.kernel, first))
      end(first)
      await program.over
      end(child)
      Atomics.store(kernel.words, G.PidsAgain, 1)
      Atomics.store(kernel.words, G.NextPid, program.pid)
      return program
    },
    asksToOpen: (program: Program) => void worker.open(beside.kernel, callerOf(program)),
    closes: (program: Program, id: number) => worker.close(beside.kernel, callerOf(program), id),
    /** The page gets the next message of the Worker. */
    arrives(): Answer | undefined {
      const message = sent.shift()!
      return "number" in message ? desk.answer(message.graphics) : void desk.hear(message.graphics)
    },
    open(program: Program): Answer {
      worker.open(beside.kernel, callerOf(program))
      return desk.answer(sent.pop()!.graphics as Question)
    },
    find({ pid }: Program, id: number) {
      const image = kernel.proc(kernel.find(pid), P.Executed)
      return desk.answer({ kind: Ask.Find, pid, image, id, worker: WORKER })
    },
  }
}

test("a program without a graphics session doesn't get that of an ended one with its number", async () => {
  const { gone, newSession, open, start } = await world()
  const old = await gone(newSession())
  const next = await start()
  expect(next.pid).toBe(old.pid)
  expect(open(next)).toBe(-ENODEV)
})

test("a program keeps its graphics session when the page has heard of the end of the one before", async () => {
  const { gone, newSession, open, start } = await world()
  const first = newSession()
  const old = await gone(first)
  const next = await start(newSession())
  expect(next.pid).toBe(old.pid)
  await old.left
  first.revoke()
  expect(open(next)).toBeObject()
})

test("a program neither finds the open connection of an ended one with its number nor is refused its own", async () => {
  const { find, gone, newSession, open, start } = await world(2 * CONNECTION_BYTES)
  const answers: unknown[] = []
  const old = await gone(newSession(), (program) => answers.push(open(program)))
  expect(answers).toEqual([expect.objectContaining({ id: 1 })])
  // As long as it takes at least until the numbers begin again: the two don't begin in the same moment.
  await Bun.sleep(2)
  const next = await start(newSession())
  expect(next.pid).toBe(old.pid)
  expect(find(next, 1)).toBe(-EBADF)
  const own = open(next)
  expect(own).toBeObject()
  expect(own).not.toBe(answers[0])
  expect(find(next, 1)).toBe(own)
})

test("the question of a killed program opens nothing for the next one with its number", async () => {
  const { arrives, asksToOpen, gone, newSession, open, start } = await world(2 * CONNECTION_BYTES)
  const old = await gone(newSession(), asksToOpen)
  await Bun.sleep(2)
  const next = await start(newSession())
  expect(next.pid).toBe(old.pid)
  expect(arrives()).toBe(-EPIPE)
  expect(open(next)).toBeObject()
})

test("a killed program doesn't close the connection of the next one with its number", async () => {
  const { arrives, closes, find, gone, newSession, open, start } = await world(2 * CONNECTION_BYTES)
  const old = await gone(newSession(), (program) => {
    expect(open(program)).toEqual(expect.objectContaining({ id: 1 }))
    closes(program, 1)
  })
  await Bun.sleep(2)
  const next = await start(newSession())
  expect(next.pid).toBe(old.pid)
  const own = open(next)
  expect(own).toEqual(expect.objectContaining({ id: 1 }))
  arrives()
  expect(find(next, 1)).toBe(own)
})
