/** The page's half of the graphics card with a display's Worker in this one, and Workers that ask it. No program runs. */
import { createHost, setProcessWord } from "../processes.ts"
import { createDisplayOwner, type DisplayGpuClient } from "../../../browser/display/owner.ts"
import * as gpu from "../../../browser/gpu/service.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Guest } from "../../../kernel/abi/guest.ts"
import { NO_DEADLINE } from "../../../kernel/abi/placement.ts"
import type { Caller } from "../../../kernel/graphics/calls.ts"
import {
  type Answer,
  Ask,
  type Gone,
  type GraphicsRequest,
  type OpenQuestion,
  Tell,
} from "../../../kernel/graphics/messages.ts"
import { Questions } from "../../../kernel/graphics/questions.ts"
import { GraphicsDesk } from "../../../kernel/page/api/windows/desk.ts"
import type { Program } from "../../../kernel/page/own/process.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "../../fixtures/display/mock-display.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { beganAt } from "../../../kernel/tables/commands.ts"
import { P, ProcState } from "../../../kernel/tables/layout.ts"
import { makeWorld, newWorker, type OTHER, WORKER, type World } from "../world.ts"

/** As much as a page needs for one, and not enough for two. */
export const CONNECTION_BYTES = 5.5 * 1024 * 1024
export const APP = 7

/** A program that the page has started, and how it ends. */
export function appWith(pid: number) {
  const over = Promise.withResolvers<number>()
  const app: Program = {
    pid,
    over: over.promise,
    left: over.promise,
    signal: async () => {},
    endTree: async () => {},
  }
  return { app, over }
}
/** A graphics card that has no adapter. */
const CARD = { root: {}, gpu }
/** The same in a browser without WebGPU. */
export const NO_CARD = { gpu }
/** A page that may count so much shared memory. Its programs are on tables of their own, or on those of `world`. */
export function pageWith(
  budget: number,
  card: typeof CARD | typeof NO_CARD = CARD,
  world: World = makeWorld(),
) {
  const { kernel, at, tasks } = world
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  const { worker } = createInProcessDisplayWorker(card)
  /** While it holds, the display's Worker hears nothing. */
  const holding = { isOn: false, messages: [] as unknown[] }
  const passOn = worker.postMessage.bind(worker)
  worker.postMessage = (message: unknown): void => {
    if (holding.isOn) holding.messages.push(message)
    else passOn(message)
  }
  const hold = (): void => void (holding.isOn = true)
  const goOn = (): void => {
    holding.isOn = false
    holding.messages.splice(0).forEach((message) => passOn(message))
  }
  const owner = createDisplayOwner(() => {}, { worker: () => worker })
  const dropped: (Gone & { readonly worker: number })[] = []
  const workers = new Map<number, Questions>()
  const dropGraphics = (number: number, gone: Gone): void => {
    dropped.push({ worker: number, ...gone })
    workers.get(number)?.hear({ graphics: gone })
  }
  const watches = new Set<() => void>()
  const notices = {
    watch(_at: number, each: () => void) {
      watches.add(each)
      return () => void watches.delete(each)
    },
  }
  const desk = new GraphicsDesk(owner, ledger.openRuntime(platform), {
    kernel,
    notices,
    dropGraphics,
  } as unknown as ConstructorParameters<typeof GraphicsDesk>[2])
  /** Each process has a row of its own. */
  const rows = new Map<number, number>()
  const rowOf = (pid: number): number => {
    const known = rows.get(pid)
    if (known !== undefined) return known
    const row = createHost(kernel, WORKER)
    setProcessWord(kernel, row, P.Pid, pid)
    rows.set(pid, row)
    return row
  }
  const imageOf = (pid: number) => ({ pid, image: kernel.proc(rowOf(pid), P.Executed) })
  const beganOf = (pid: number): number => beganAt(kernel.words, rowOf(pid))
  const question = (pid: number, app = APP): OpenQuestion => ({
    kind: Ask.Open,
    ...imageOf(pid),
    slot: rowOf(pid),
    began: beganOf(pid),
    app,
    worker: WORKER,
  })
  const open = (pid: number, app = APP): Answer => desk.answer(question(pid, app))
  const find = (pid: number, id: number, by = WORKER): Answer =>
    desk.answer({ kind: Ask.Find, ...imageOf(pid), id, worker: by })
  const close = (pid: number, id: number, by = WORKER): void =>
    desk.hear({ kind: Tell.Close, ...imageOf(pid), began: beganOf(pid), id, worker: by })
  const end = (pid: number): void => {
    setProcessWord(kernel, rowOf(pid), P.State, ProcState.Free)
    desk.hear({ kind: Tell.Ended, pid })
  }
  /** The process goes on with another program. */
  const execute = (pid: number): void =>
    setProcessWord(kernel, rowOf(pid), P.Executed, imageOf(pid).image + 1)
  /** The page looks at the tables by itself, as it does all the time. */
  const look = (): void => watches.forEach((each) => each())
  const counted = (): number => ledger.snapshot().reservedBytes

  /** A Worker whose programs ask this page, and hear its answers at once. */
  function workerWith(number: typeof WORKER | typeof OTHER) {
    const { memory } = kernel
    const own = number === WORKER ? kernel : newWorker(memory, at, number, tasks).kernel
    const questions: Questions = new Questions((request: GraphicsRequest) => {
      if (!("number" in request)) return desk.hear(request.graphics)
      questions.hear({ graphics: desk.answer(request.graphics), number: request.number })
    })
    workers.set(number, questions)
    return { questions, threadOf: (pid: number) => callerFor(own, questions, rowOf(pid), pid) }
  }
  return {
    kernel,
    imageOf,
    beganOf,
    execute,
    look,
    hold,
    goOn,
    desk,
    owner,
    question,
    open,
    find,
    close,
    end,
    counted,
    dropped,
    workerWith,
  }
}
function callerFor(kernel: WorkerKernel, page: Questions, slot: number, pid: number) {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = new Guest()
  guest.bind(memory)
  const caller: Caller = {
    seat: { proc: { slot, pid, deadline: Infinity }, deadline: NO_DEADLINE },
    guest,
    calls: { kernel, tick: () => 0 },
    page,
    noted: new WeakMap(),
    BLOCK,
    NO_DEADLINE,
  }
  /** Makes a call again until it needs to wait no more. */
  const made = async (call: (caller: Caller) => number): Promise<number> => {
    for (;;) {
      const result = call(caller)
      if (result !== BLOCK) return result
      await Bun.sleep(1)
    }
  }
  return { caller, made, bytes: new Uint8Array(memory.buffer), view: new DataView(memory.buffer) }
}
/** The same with one program that has a session. */
export function setup(budget: number, cleanups: (() => unknown)[], card?: typeof NO_CARD) {
  mockDomEnvironment(cleanups)
  const page = pageWith(budget, card)
  cleanups.push(() => page.owner.dispose())
  const clients: DisplayGpuClient[] = []
  const session = page.owner.display.createGraphicsSession((client) => void clients.push(client))
  const { app, over } = appWith(APP)
  page.desk.allow(session, app)
  return { ...page, session, clients, over }
}
