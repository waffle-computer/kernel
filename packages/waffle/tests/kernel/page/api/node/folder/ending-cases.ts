/** What stays of the files that a thread has opened when it ends. The threads are real, and the kernel's tables aren't needed for it. */
import { constants, openSync, writeSync } from "node:fs"
import { extname } from "node:path"
import { EACCES } from "../../../../../../kernel/abi/wire.ts"
import { computer, type Seen } from "../../../../../../kernel/node/folder/computer.ts"
import { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { OpenFiles } from "../../../../../../kernel/node/folder/open-files.ts"
import { Table, TABLE_BYTES } from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import { LockTable } from "../../../../../../kernel/node/locks.ts"
import { PROGRAM } from "../../../../../../kernel/node/places.ts"
import { HostWorker } from "../../../../../../kernel/node/thread.ts"
import { comes, type PageCase, sleep, textOf } from "../../case.ts"
import { until } from "../../life/tools.ts"
import { moduleOf } from "../thread-cases.ts"
import { inTree, INSIDE, openIn, type Tree } from "./tree.ts"

const THREAD = 1
const ROUNDS = 25
/** More than there is room for. */
const MANY = 5000
const partOf = (name: string): string =>
  JSON.stringify(new URL(`./folder/${name}${extname(PROGRAM.pathname)}`, PROGRAM).href)
/** `open` is the folder as the thread has it, and `from` opens the file. */
const threadWith = (path: string, work: string): string => `
  import { openSync, readSync } from "node:fs"
  import { workerData } from "node:worker_threads"
  import { OpenFiles } from ${partOf("open-files")}
  import { receiveFrom } from ${partOf("for-threads")}
  const open = new OpenFiles(() => receiveFrom(workerData.folder))
  const from = () => openSync(${JSON.stringify(path)}, "r")
  const seen = { dev: 0n, ino: 0n }
  ${work}`

/** What the two threads of a case tell each other, as the mark of their file. */
const Step = { READY: 1, IS_IN: 2, COMES: 3 } as const
/** Enough for a thread that nothing holds up. */
const SOON_MS = 20
/** Moves on by one, and begins while another thread is about to do that. It runs in the thread, so it may use nothing from here. */
function moveSecond(open: OpenFiles, ticket: number, step: typeof Step): number | undefined {
  const mark = (said: number) => open.using(ticket, (row) => open.mark(row, said))
  mark(step.READY)
  while (open.using(ticket, (row) => open.markOf(row)) !== step.IS_IN) continue
  mark(step.COMES)
  return open.move(ticket, (_, position) => position + 1)
}
function computeFor(ms: number): void {
  const end = performance.now() + ms
  while (performance.now() < end) continue
}

/** Only locks ask which file it is, and nobody locks it here. */
const NOBODY = { dev: 0n, ino: 0n } as Seen
const newTable = (): Table => new Table(new SharedArrayBuffer(TABLE_BYTES))

/** The page ends a thread that is still in a call after this. */
const LIMIT_MS = 20
/** When a thread hasn't come so far by then, it never does. */
const LATE_MS = 3000
class Scene {
  readonly threads: ForThreads
  private readonly worker: HostWorker
  private readonly said: Promise<unknown>
  constructor(
    code: string,
    readonly table = newTable(),
    private readonly thread = THREAD,
  ) {
    this.threads = new ForThreads(table, computer, LIMIT_MS)
    const stop = (): Promise<void> | undefined => this.threads.stop(thread)
    this.worker = new HostWorker(moduleOf(code), new LockTable().ask, stop)
    const said = Promise.withResolvers<unknown>()
    this.said = said.promise
    this.worker.onmessage = ({ data }) => said.resolve(data)
    this.worker.onerror = ({ message }) => said.reject(new Error(message))
    this.worker.tellOfFolder(this.threads.begin(thread))
  }
  /** What it has said first, or undefined when it doesn't for long. */
  async says(): Promise<unknown> {
    return (await comes(this.said, LATE_MS)) ? this.said : undefined
  }
  /** What the thread has said first. It is over then, and what it had for itself is closed. */
  async over(afterMs = 0): Promise<unknown> {
    const said = await this.said
    await sleep(afterMs)
    await this.end()
    return said
  }
  async end(): Promise<void> {
    this.worker.terminate()
    await this.worker.exited
    this.threads.ended(this.thread)
  }
  /** The folder as another thread has it. */
  get others(): OpenFiles {
    return filesOf(this.table)
  }
}
/** The folder as a thread has it that nobody ends, or as the one with this number. */
function filesOf(table: Table, thread = 0): OpenFiles {
  const open = new OpenFiles(() => {
    throw new Error("it knows its table")
  })
  const turn = new Turn(thread === 0 ? new Int32Array(TURN_WORDS) : table.turnAt(thread))
  open.share({ table, turn, thread })
  return open
}
const withThread = (work: string, got: (scene: Scene, tree: Tree) => Promise<unknown>) => () =>
  inTree((tree) => got(new Scene(threadWith(tree.at("file"), work)), tree))

/** Another thread drops the last descriptor of a file in the middle of a call with it, or closes it too, and then it ends. */
function readWhileClosed(tree: Tree, how: string): readonly unknown[] {
  const table = newTable()
  const open = filesOf(table)
  const closer = filesOf(table, THREAD)
  const from = (): number => openSync(tree.at("file"), "r")
  const ticket = open.open(from, NOBODY, (own) => own)
  const bytes = new Uint8Array(INSIDE.length)
  const isStillOpen = open.using(ticket, (row) => {
    closer.closeLater(ticket)
    if (how === "closed") closer.closeNow()
    new ForThreads(table, computer).ended(THREAD)
    computer.read(open.fileOf(row), bytes, 0)
    return table.hasFiles && openIn(tree).length === 1
  })
  return [how, textOf(bytes), isStillOpen, openIn(tree)]
}
/** Code for a thread that says it when it is at the position of this file, and does something there. */
const moveIn = (ticket: number, work = ""): string => `
  open.move(${ticket}, (row, position) => {
    open.mark(row, ${Step.IS_IN})
    ${work}
    return position
  })`
async function endedInSlowCall(tree: Tree): Promise<readonly unknown[]> {
  tree.fifo("slow")
  const path = tree.at("slow")
  const table = newTable()
  const open = filesOf(table)
  // Open for writing too, so that a reader waits for bytes and not for a writer.
  const ticket = open.openOwn(() => openSync(path, constants.O_RDWR), NOBODY)
  const read = `postMessage(0); ${moveIn(ticket, "readSync(open.fileOf(row), new Uint8Array(1))")}`
  const slow = new Scene(threadWith(path, read), table)
  const step = (): unknown => open.using(ticket, (row) => open.markOf(row))
  const isIn = await until(() => step() === Step.IS_IN)
  const isComing = `open.using(${ticket}, (row) => open.mark(row, ${Step.COMES}))`
  const waits = `${isComing}; ${moveIn(ticket)}; postMessage("has moved")`
  const next = new Scene(threadWith(path, waits), table, THREAD + 1)
  // It has to wait already when the first one ends, so that somebody must wake it.
  const isNext = await until(() => step() === Step.COMES)
  const over = slow.over(SOON_MS)
  await sleep(SOON_MS + 2 * LIMIT_MS)
  // Only now its call ends, and the thread with it.
  open.using(ticket, (row) => writeSync(open.fileOf(row), "x"))
  await over
  const said = await next.says()
  await next.end()
  open.close(ticket)
  return [isIn, isNext, said, openIn(tree)]
}

export const endingCases: readonly PageCase[] = [
  {
    name: "ending: a file stays open for the other threads when the one ends that has opened it",
    right: [INSIDE, true, true, []],
    got: withThread(
      "postMessage(open.open(from, seen, (ticket) => ticket))",
      async (scene, tree) => {
        const ticket = (await scene.over()) as number
        const { others } = scene
        const bytes = new Uint8Array(INSIDE.length)
        others.using(ticket, (row) => computer.read(others.fileOf(row), bytes, 0))
        const wasOpen = openIn(tree).length === 1
        others.close(ticket)
        const isGone = others.using(ticket, () => true) === undefined
        return [textOf(bytes), wasOpen, isGone, openIn(tree)]
      },
    ),
  },
  {
    name: "ending: files that can't be opened take no room",
    right: [-EACCES, true],
    got: () =>
      inTree(async (tree) => {
        const open = filesOf(newTable())
        let said = 0
        for (let i = 0; i < MANY; i++) said = open.openOwn(() => -EACCES, NOBODY)
        const ticket = open.openOwn(() => openSync(tree.at("file"), "r"), NOBODY)
        open.close(ticket)
        return [said, ticket >= 0]
      }),
  },
  {
    name: "ending: what no other thread knows of is closed with the thread",
    right: [0, []],
    got: withThread(
      "open.openOwn(from, seen); postMessage(open.openOwn(from, seen))",
      async (scene, tree) => {
        await scene.over()
        return [scene.table.left().length, openIn(tree)]
      },
    ),
  },
  {
    name: "ending: what a thread was about to close is closed with the thread",
    right: [0, []],
    got: withThread(
      "open.closeLater(open.open(from, seen, (ticket) => ticket)); postMessage(0)",
      async (scene, tree) => {
        await scene.over()
        return [scene.table.left().length, openIn(tree)]
      },
    ),
  },
  {
    name: "ending: a file isn't closed while another thread reads it, when the one ends that has closed it",
    right: [
      ["dropped", INSIDE, true, []],
      ["closed", INSIDE, true, []],
    ],
    got: () => inTree((tree) => ["dropped", "closed"].map((how) => readWhileClosed(tree, how))),
  },
  {
    name: "ending: a file that another thread closes before it is open is closed with that thread",
    right: [1, []],
    got: () =>
      inTree((tree) => {
        const table = newTable()
        const closer = filesOf(table, THREAD)
        let own = -1
        filesOf(table).openFor({
          give: (ticket) => (own = ticket),
          open() {
            closer.closeLater(own)
            return { file: openSync(tree.at("file"), "r"), seen: NOBODY }
          },
          isOpen: () => {},
          takeBack: () => {},
        })
        const before = openIn(tree).length
        new ForThreads(table, computer).ended(THREAD)
        return [before, openIn(tree)]
      }),
  },
  {
    name: "ending: a thread that is ended in a slow call at the position leaves it to the next one",
    right: [true, true, "has moved", []],
    got: () => inTree(endedInSlowCall),
  },
  {
    name: "ending: threads that move on in one open file do so one after the other",
    right: 2,
    got: () =>
      inTree(async (tree) => {
        const path = tree.at("file")
        const table = newTable()
        const open = filesOf(table)
        const ticket = open.openOwn(() => openSync(path, "r"), NOBODY)
        const work = `postMessage((${moveSecond})(open, ${ticket}, ${JSON.stringify(Step)}))`
        const scene = new Scene(threadWith(path, work), table)
        const step = (): unknown => open.using(ticket, (row) => open.markOf(row))
        await until(() => step() === Step.READY)
        open.move(ticket, (_, position) => {
          open.using(ticket, (row) => open.mark(row, Step.IS_IN))
          while (step() !== Step.COMES) continue
          computeFor(SOON_MS)
          return position + 1
        })
        const second = await scene.over()
        open.close(ticket)
        return second
      }),
  },
  {
    name: "ending: a thread that opens and closes files all the time leaves none behind",
    right: [],
    got: () =>
      inTree(async (tree) => {
        const busy = "postMessage(0); for (;;) open.close(open.openOwn(from, seen))"
        const left: string[] = []
        for (let round = 0; round < ROUNDS; round++) {
          await new Scene(threadWith(tree.at("file"), busy)).over(round % 3)
          left.push(...openIn(tree))
        }
        return left
      }),
  },
]
