/** Whether a program that connects to a service of the page may use the graphics card, on real tables. A test plays the programs. */
import { afterAll, afterEach, expect, type Mock, spyOn, test } from "bun:test"
import { G, NONE, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { appOf } from "../../../kernel/tables/apps.ts"
import { createDisplayOwner, type GraphicsSession } from "../../../browser/display/owner.ts"
import { ENODEV } from "../../../kernel/abi/wire.ts"
import { Ask, type Image, Tell } from "../../../kernel/graphics/messages.ts"
import { GraphicsDesk } from "../../../kernel/page/api/windows/desk.ts"
import { Directories } from "../../../kernel/page/own/directories.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { PageProcess, type Program, type StartPlan } from "../../../kernel/page/own/process.ts"
import { SocketFileInRust } from "../../../kernel/page/own/network/socket-file-in-rust.ts"
import { SocketFileInTypeScript } from "../../../kernel/page/own/network/socket-file-in-typescript.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "../../fixtures/display/mock-display.ts"
import * as gpu from "../../../browser/gpu/service.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { KernelRows } from "../core.ts"
import { unix } from "../core/socket-steps.ts"
import { machineOf } from "../page/api/life/machine.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { Client } from "../sockets/clients.ts"
import { CONNECTION_BYTES } from "./page-half.ts"

await chooseForFile(afterAll)

const FOLDER = "/tmp"
const DOOR = `${FOLDER}/door`
const FOR_ALL = 0o666
const WORKER = 6
const MOST_WAITING = 8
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

/** A page with a display and a service, and programs that connect to it. */
async function world() {
  mockDomEnvironment(cleanups)
  const { kernel, files, core, beside, image } = machineOf()
  const notices = new Notices(kernel.words)
  cleanups.push(() => notices.stop())
  const { signal } = new AbortController()
  const life = { signal, ending: signal }
  const process = await PageProcess.open(kernel, files, image, notices, life, core)
  cleanups.push(() => process.stop())

  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(CONNECTION_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  let workers = 0
  const worker = (): Worker => {
    workers++
    return createInProcessDisplayWorker({ root: {}, gpu }).worker
  }
  const owner = createDisplayOwner(() => {}, { worker })
  cleanups.push(() => owner.dispose())
  const machine = { kernel, notices, dropGraphics: () => {} }
  const desk = new GraphicsDesk(owner, ledger.openRuntime(platform), machine)
  cleanups.push(() => desk.end())

  const directories = new Directories(files)
  const outside = await Outside.start(kernel, { core })
  cleanups.push(() => outside.stop())
  const place = { directory: await directories.hold(FOLDER), name: "door", uid: 0, gid: 0 }
  const file = files.inRust
    ? await SocketFileInRust.at(files, files.inRust, directories, place)
    : await SocketFileInTypeScript.at(files, directories, place)
  const listener = await outside.listenAt(MOST_WAITING, (socket) => file.give(outside, socket))
  expect(beside.root.chmod(DOOR, FOR_ALL)).toBe(0)
  /** The page accepts the next connection only now, and learns who has made it. */
  const peer = async () => outside.peerOf(await outside.accept(listener))

  const other = beside.world.kernel
  const taskOf = (pid: number): Task => makeTask(kernel.find(pid), pid)
  /** The next program of a process begins, as in the Worker that has read it. */
  const execute = ({ slot }: Task): void => beside.world.programs.prepareExec(slot)
  const start = async (session?: GraphicsSession): Promise<Started> =>
    begun((await process.start(PLAN, signal))!, session)
  /** Process number 1, as `boot` starts it. */
  const boot = async (session: GraphicsSession): Promise<Started> =>
    begun((await process.startFirst(PLAN, () => {}))!, session)
  const begun = (program: Program, session?: GraphicsSession): Started => {
    if (session) desk.allow(session, program)
    const task = taskOf(program.pid)
    setProcessWord(kernel, task.slot, P.Worker, WORKER)
    setProcessWord(kernel, task.slot, P.State, ProcState.Running)
    execute(task)
    return { program, task }
  }
  const connect = (task: Task): void => {
    const line = new Client(beside, 0, task).open(Domain.UNIX)
    expect(line.connect(unix(DOOR))).toBe(0)
  }
  const end = ({ slot }: Task): void => endProcess(other, slot, 0)
  /** It opens the card itself. */
  const open = (task: Task) =>
    desk.answer({
      kind: Ask.Open,
      ...imageOf(task),
      began: beganOf(task),
      slot: task.slot,
      app: appOf(kernel, task.slot),
      worker: WORKER,
    })
  const imageOf = ({ slot, pid }: Task): Image => ({ pid, image: kernel.proc(slot, P.Executed) })
  const beganOf = ({ slot }: Task): number => kernel.commands.beganAt(slot)
  return {
    beganOf,
    beside,
    boot,
    connect,
    desk,
    end,
    execute,
    imageOf,
    kernel,
    open,
    owner,
    peer,
    start,
    newSession: () => owner.display.createGraphicsSession(() => {}),
    /** Shared memory of connections to the card, and display Workers. */
    made: () => [ledger.snapshot().reservedBytes, workers],
  }
}
interface Started {
  readonly program: Program
  readonly task: Task
}

test("a program with a session is eligible before it opens the card, and the question makes nothing", async () => {
  const { connect, desk, made, newSession, peer, start } = await world()
  const { task } = await start(newSession())
  connect(task)
  const who = await peer()
  expect(who).toMatchObject({ pid: task.pid, image: 1 })
  expect(desk.isEligible(who)).toBe(true)
  expect(desk.isEligible(who)).toBe(true)
  expect(made()).toEqual([0, 0])
})

test("a program stays eligible while it has a connection to the card, and when it has closed that", async () => {
  const { beganOf, connect, desk, imageOf, newSession, open, peer, start } = await world()
  const { task } = await start(newSession())
  const link = open(task)
  if (typeof link === "number") throw new Error(`no connection to the card: ${link}`)
  connect(task)
  const who = await peer()
  expect(desk.isEligible(who)).toBe(true)
  const news = { ...imageOf(task), began: beganOf(task), id: link.id, worker: WORKER }
  desk.hear({ kind: Tell.Close, ...news })
  expect(desk.isEligible(who)).toBe(true)
})

test("a program without a session is not eligible, whoever else has one", async () => {
  const { connect, desk, newSession, peer, start } = await world()
  await start(newSession())
  const { task } = await start()
  connect(task)
  expect(desk.isEligible(await peer())).toBe(false)
})

test("the end of its session ends the right of a program, and of no other one", async () => {
  const { connect, desk, newSession, open, peer, start } = await world()
  const session = newSession()
  const one = await start(session)
  const other = await start(newSession())
  expect(open(one.task)).toBeObject()
  connect(one.task)
  const first = await peer()
  connect(other.task)
  const second = await peer()
  expect([first, second].map((who) => desk.isEligible(who))).toEqual([true, true])
  session.revoke()
  expect([first, second].map((who) => desk.isEligible(who))).toEqual([false, true])
})

test("the end of the display ends the right of all programs", async () => {
  const { connect, desk, newSession, owner, peer, start } = await world()
  const { task } = await start(newSession())
  connect(task)
  const who = await peer()
  const isOver = owner.dispose()
  expect(desk.isEligible(who)).toBe(false)
  await isOver
})

test("the program after the one that has connected gives that one no right, and has its own", async () => {
  const { connect, desk, execute, newSession, peer, start } = await world()
  const { task } = await start(newSession())
  connect(task)
  // The page has not accepted it yet.
  execute(task)
  const before = await peer()
  expect(before.image).toBe(1)
  expect(desk.isEligible(before)).toBe(false)
  connect(task)
  const after = await peer()
  expect(after).toMatchObject({ pid: task.pid, image: 2 })
  expect([before, after].map((who) => desk.isEligible(who))).toEqual([false, true])
})

test("a child has the right of its app once it has begun a program", async () => {
  const { beside, connect, desk, end, execute, newSession, peer, start } = await world()
  const { task } = await start(newSession())
  const child = beside.fork(task)
  connect(child)
  const copy = await peer()
  expect(copy).toMatchObject({ pid: child.pid, image: 0 })
  expect(desk.isEligible(copy)).toBe(false)
  execute(child)
  connect(child)
  const who = await peer()
  expect([copy, who].map((one) => desk.isEligible(one))).toEqual([false, true])
  // The first process of the app may end before the others.
  end(task)
  expect(desk.isEligible(who)).toBe(true)
})

test("a program that has ended is not eligible, also when the page has not accepted it before", async () => {
  const { connect, desk, end, newSession, peer, start } = await world()
  const { program, task } = await start(newSession())
  connect(task)
  end(task)
  const who = await peer()
  expect(who.pid).toBe(task.pid)
  expect(desk.isEligible(who)).toBe(false)
  await program.left
  expect(desk.isEligible(who)).toBe(false)
})

test("the next process with the same number has nothing to do with the one that has connected", async () => {
  const { connect, desk, end, execute, kernel, newSession, peer, start } = await world()
  const first = await start(newSession())
  connect(first.task)
  const who = await peer()
  const again = async (session?: GraphicsSession): Promise<Started> => {
    // As when the numbers have begun again.
    Atomics.store(kernel.words, G.NextPid, who.pid)
    const next = await start(session)
    expect(next.task.pid).toBe(who.pid)
    return next
  }
  end(first.task)
  await first.program.left
  // The same number of programs, and no session.
  const second = await again()
  expect(desk.isEligible(who)).toBe(false)
  end(second.task)
  await second.program.left
  const third = await again(newSession())
  execute(third.task)
  expect(desk.isEligible(who)).toBe(false)
  connect(third.task)
  expect(desk.isEligible(await peer())).toBe(true)
})

/** What the app gets that has the number of an ended one: nothing, a session of its own, or the session that the ended one had too. */
const NextSession = { NONE: "no", OWN: "its own", SAME: "the same" } as const
/** Whether the page has heard that the last process of the old app is gone. */
const Cleanup = { ORDINARY: "in time", DELAYED: "late" } as const
for (const cleanup of Object.values(Cleanup))
  for (const given of Object.values(NextSession))
    test(`an app with ${given} session gets the number of an ended one, which the page hears ${cleanup}`, async () => {
      const { beside, connect, desk, end, execute, kernel, newSession, open, peer, start } =
        await world()
      const first = newSession()
      const old = await start(first)
      const child = beside.fork(old.task)
      execute(child)
      end(old.task)
      await old.program.over
      connect(child)
      expect(desk.isEligible(await peer())).toBe(true)
      end(child)
      if (cleanup === Cleanup.ORDINARY) await old.program.left
      // The numbers have begun again, and the core looks for one that nobody has.
      Atomics.store(kernel.words, G.PidsAgain, 1)
      Atomics.store(kernel.words, G.NextPid, old.task.pid)
      const sessions = {
        [NextSession.NONE]: () => undefined,
        [NextSession.OWN]: newSession,
        [NextSession.SAME]: () => first,
      }
      const session = sessions[given]()
      const next = await start(session)
      expect(next.task.pid).toBe(old.task.pid)
      const has = session !== undefined
      connect(next.task)
      const who = await peer()
      expect(desk.isEligible(who)).toBe(has)
      await old.program.left
      // Whatever still follows from the end of the old one.
      await Bun.sleep(1)
      expect(desk.isEligible(who)).toBe(has)
      if (given === NextSession.OWN) first.revoke()
      expect(desk.isEligible(who)).toBe(has)
      const opened = open(next.task)
      expect(typeof opened === "object" ? true : opened).toBe(has || -ENODEV)
      end(next.task)
      await next.program.left
      expect(desk.isEligible(who)).toBe(false)
    })

test("process number 1 may use the card until it ends, and no other program gets its number", async () => {
  const { boot, connect, desk, end, kernel, newSession, peer, start } = await world()
  const first = await boot(newSession())
  expect([first.task.pid, kernel.words[G.PidsAgain]]).toEqual([1, 1])
  connect(first.task)
  const who = await peer()
  expect(desk.isEligible(who)).toBe(true)
  Atomics.store(kernel.words, G.NextPid, KernelRows.LAST_PID)
  const last = await start()
  const again = await start()
  expect(last.task.pid).toBe(KernelRows.LAST_PID)
  expect(again.task.pid).toBeGreaterThan(1)
  connect(again.task)
  expect(desk.isEligible(await peer())).toBe(false)
  expect(desk.isEligible(who)).toBe(true)
  end(first.task)
  expect(desk.isEligible(who)).toBe(false)
})

/** Runs `act` right before the page's read number `step` in `look`. Answers what `look` says, and whether it came so far. */
function meanwhile<T>(step: number, act: () => void, look: () => T): readonly [T, boolean] {
  const load = Atomics.load.bind(Atomics) as (words: Int32Array, at: number) => number
  let left = step
  const reads = spyOn(Atomics, "load") as unknown as Mock<typeof load>
  reads.mockImplementation((words, at) => {
    if (--left === 0) act()
    return load(words, at)
  })
  try {
    const said = look()
    return [said, left <= 0]
  } finally {
    reads.mockRestore()
  }
}

test("a look without the lock never takes a part of the next process for the one that has connected", async () => {
  const { beside, desk, end, execute, imageOf, kernel, newSession, start } = await world()
  const allowed = await start(newSession())
  const stranger = await start()
  // Their children are gone at once when they end.
  for (const { task } of [allowed, stranger])
    setProcessWord(kernel, task.slot, P.NoChildWait, Number(true))
  /** A child that has begun so many programs. */
  const childOf = ({ task }: Started, programs: number): Task => {
    const child = beside.fork(task)
    for (let begun = 0; begun < programs; begun++) execute(child)
    return child
  }
  // It has gone on with another program, or nobody has allowed it the card. The next one in its row has what it lacks.
  const cases = [
    { from: allowed, programs: 2 },
    { from: stranger, programs: 1 },
  ]
  for (const { from, programs } of cases) {
    let step = 0
    for (let isInside = true; isInside;) {
      const child = childOf(from, programs)
      const who = { pid: child.pid, image: 1 }
      let next: Task | undefined
      const replace = (): void => {
        end(child)
        next = childOf(allowed, 1)
      }
      const [said, wasInside] = meanwhile(++step, replace, () => desk.isEligible(who))
      expect([step, said]).toEqual([step, false])
      isInside = wasInside
      if (next) expect([next.slot, imageOf(next).image]).toEqual([child.slot, 1])
      end(next ?? child)
    }
    // The state, the number and the app, at least.
    expect(step).toBeGreaterThan(3)
  }
})

test("a program that goes on with another one or ends during the look is not eligible afterwards", async () => {
  const { beside, desk, end, execute, kernel, newSession, start } = await world()
  const { task } = await start(newSession())
  setProcessWord(kernel, task.slot, P.NoChildWait, Number(true))
  for (const change of [execute, end]) {
    let step = 0
    for (let isInside = true; isInside;) {
      const child = beside.fork(task)
      execute(child)
      const who = { pid: child.pid, image: 1 }
      const [said, wasInside] = meanwhile(
        ++step,
        () => change(child),
        () => desk.isEligible(who),
      )
      isInside = wasInside
      expect(isInside || said).toBe(true)
      expect(desk.isEligible(who)).toBe(!isInside)
      if (change !== end || !isInside) end(child)
    }
  }
})
