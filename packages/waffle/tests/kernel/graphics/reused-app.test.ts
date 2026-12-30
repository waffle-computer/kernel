/** Which graphics session a program has that got the number of an ended one. Real tables and the page's own process. No program runs. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { GraphicsSession } from "../../../browser/display/owner.ts"
import { ENODEV } from "../../../kernel/abi/wire.ts"
import { Ask } from "../../../kernel/graphics/messages.ts"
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

async function world() {
  mockDomEnvironment(cleanups)
  const { kernel, process, stop } = await openPage()
  cleanups.push(stop)
  const beside = workerOn(kernel.memory, kernel.at, WORKER, [])
  const { desk, owner } = pageWith(CONNECTION_BYTES, undefined, beside)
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
  return {
    newSession: () => owner.display.createGraphicsSession(() => {}),
    start,
    /** Nobody of it is left, and the page has not heard of that. The next program gets its number. */
    async gone(session: GraphicsSession): Promise<Program> {
      const program = await start(session)
      const first = kernel.find(program.pid)
      const child = runs(forkProcess(beside.kernel, first))
      end(first)
      await program.over
      end(child)
      Atomics.store(kernel.words, G.PidsAgain, 1)
      Atomics.store(kernel.words, G.NextPid, program.pid)
      return program
    },
    open({ pid }: Program) {
      const slot = kernel.find(pid)
      const image = kernel.proc(slot, P.Executed)
      return desk.answer({ kind: Ask.Open, pid, image, slot, app: pid, worker: WORKER })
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
