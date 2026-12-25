/** What stays of the files that a thread has opened when it ends. The threads are real, and the kernel's tables aren't needed for it. */
import { openSync } from "node:fs"
import { extname } from "node:path"
import { EACCES } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { OpenFiles } from "../../../../../../kernel/node/folder/open-files.ts"
import { Table, TABLE_BYTES } from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import { LockTable } from "../../../../../../kernel/node/locks.ts"
import { PROGRAM } from "../../../../../../kernel/node/places.ts"
import { HostWorker } from "../../../../../../kernel/node/thread.ts"
import { type PageCase, sleep, textOf } from "../../case.ts"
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
  import { openSync } from "node:fs"
  import { workerData } from "node:worker_threads"
  import { OpenFiles } from ${partOf("open-files")}
  import { receiveFrom } from ${partOf("for-threads")}
  const open = new OpenFiles(() => receiveFrom(workerData.folder))
  const from = () => openSync(${JSON.stringify(path)}, "r")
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

const newTable = (): Table => new Table(new SharedArrayBuffer(TABLE_BYTES))

class Scene {
  readonly threads: ForThreads
  private readonly worker: HostWorker
  private readonly said: Promise<unknown>
  constructor(
    code: string,
    readonly table = newTable(),
  ) {
    this.threads = new ForThreads(table, computer)
    const stop = (): Promise<void> | undefined => this.threads.stop(THREAD)
    this.worker = new HostWorker(moduleOf(code), new LockTable().ask, stop)
    const said = Promise.withResolvers<unknown>()
    this.said = said.promise
    this.worker.onmessage = ({ data }) => said.resolve(data)
    this.worker.onerror = ({ message }) => said.reject(new Error(message))
    this.worker.tellOfFolder(this.threads.begin(THREAD))
  }
  /** What the thread has said first. It is over then, and what it had for itself is closed. */
  async over(afterMs = 0): Promise<unknown> {
    const said = await this.said
    await sleep(afterMs)
    this.worker.terminate()
    await this.worker.exited
    this.threads.ended(THREAD)
    return said
  }
  /** The folder as another thread has it. */
  get others(): OpenFiles {
    return filesOf(this.table)
  }
}
/** The folder as a thread has it that nobody ends. */
function filesOf(table: Table): OpenFiles {
  const open = new OpenFiles(() => {
    throw new Error("it knows its table")
  })
  open.share({ table, turn: new Turn(new Int32Array(TURN_WORDS)), thread: 0 })
  return open
}
const withThread = (work: string, got: (scene: Scene, tree: Tree) => Promise<unknown>) => () =>
  inTree((tree) => got(new Scene(threadWith(tree.at("file"), work)), tree))

export const endingCases: readonly PageCase[] = [
  {
    name: "ending: a file stays open for the other threads when the one ends that has opened it",
    right: [INSIDE, true, true, []],
    got: withThread(
      "postMessage(open.open(from, false, (ticket) => ticket))",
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
        for (let i = 0; i < MANY; i++) said = open.openOwn(() => -EACCES)
        const ticket = open.openOwn(() => openSync(tree.at("file"), "r"))
        open.close(ticket)
        return [said, ticket >= 0]
      }),
  },
  {
    name: "ending: what no other thread knows of is closed with the thread",
    right: [0, []],
    got: withThread("open.openOwn(from); postMessage(open.openOwn(from))", async (scene, tree) => {
      await scene.over()
      return [scene.table.left().length, openIn(tree)]
    }),
  },
  {
    name: "ending: what a thread was about to close is closed with the thread",
    right: [0, []],
    got: withThread(
      "open.closeLater(open.open(from, false, (ticket) => ticket)); postMessage(0)",
      async (scene, tree) => {
        await scene.over()
        return [scene.table.left().length, openIn(tree)]
      },
    ),
  },
  {
    name: "ending: threads that move on in one open file do so one after the other",
    right: 2,
    got: () =>
      inTree(async (tree) => {
        const path = tree.at("file")
        const table = newTable()
        const open = filesOf(table)
        const ticket = open.openOwn(() => openSync(path, "r"))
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
        const busy = "postMessage(0); for (;;) open.close(open.openOwn(from))"
        const left: string[] = []
        for (let round = 0; round < ROUNDS; round++) {
          await new Scene(threadWith(tree.at("file"), busy)).over(round % 3)
          left.push(...openIn(tree))
        }
        return left
      }),
  },
]
