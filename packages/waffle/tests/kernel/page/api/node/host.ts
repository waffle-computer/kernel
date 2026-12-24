/**
 * A process of Node or Bun that uses the runtime without a page. The suite `host-calls` starts it and asks it for one case after
 * another. The groups' cases are the ones that a page runs, but for those that need its disk or its server.
 */
import { subscribe } from "node:diagnostics_channel"
import { readFile } from "node:fs/promises"
import { isMainThread, parentPort, type Worker as Thread, workerData } from "node:worker_threads"
import { startWithPrograms } from "../../../../../kernel/node/machine.ts"
import { loadImage, type ProgramRow } from "../../../../../kernel/late/system-image.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { commandCases } from "../commands/cases.ts"
import { filesCases } from "../files/cases.ts"
import { observeCases } from "../observe/cases.ts"
import { rootedCases } from "../rooted/cases.ts"
import { streamCases } from "../streams/cases.ts"
import { terminalCases } from "../terminals/cases.ts"
import { hostCases, type Outside, outside, type Second, second } from "./cases.ts"
import { threadCases } from "./thread-cases.ts"

/** What the suite writes into a file for this process. */
export interface HostSetup extends Outside {
  readonly rows: readonly ProgramRow[]
}
export interface Question {
  readonly id: number
  readonly op: keyof typeof ops
  readonly name: string
}
export interface Answer {
  readonly id: number
  readonly value?: unknown
  readonly error?: string
}

const setupFile = isMainThread ? process.argv[2]! : (workerData as Second).setup
const setup = JSON.parse(await readFile(setupFile, "utf8")) as HostSetup
const bytesOf = async (id: string): Promise<Uint8Array> =>
  new Uint8Array(await readFile(setup.files[id]!))
/** The programs of the system come from this process. A runtime that ends while it starts doesn't wait for them. */
let loading: Promise<unknown> = Promise.resolve()
Place.start = startWithPrograms(() => {
  const image = loadImage(setup.rows, bytesOf)
  loading = image
  return image
})
outside.all = setup
// The cases ask as a page does whether somebody has left a rejection alone. Node asks its process.
if (!("addEventListener" in globalThis))
  Object.assign(globalThis, {
    addEventListener: (_: string, listener: () => void) =>
      process.on("unhandledRejection", listener),
    removeEventListener: (_: string, listener: () => void) =>
      process.off("unhandledRejection", listener),
  })

const CASES: Readonly<Record<string, readonly PageCase[]>> = {
  commands: commandCases,
  files: filesCases,
  host: hostCases,
  observe: observeCases,
  rooted: rootedCases,
  streams: streamCases,
  terminals: terminalCases,
  threads: threadCases,
}
const all: ReadonlyMap<string, PageCase> = new Map(
  Object.entries(CASES).flatMap(([part, cases]) =>
    cases.map((one) => [`${part}: ${one.name}`, one] as const),
  ),
)
const WORK = "/work"
let place: Place | undefined

// Node opens these when a thread starts, or when somebody first asks for them. They are nothing of a runtime.
void [process.stdout, process.stderr]
/** What keeps this process alive. Bun doesn't tell, so there only the end of the process shows it. */
const resources = (): string => process.getActiveResourcesInfo().toSorted().join(" ")
/** All threads that this one has started and that haven't ended. Node tells of each. Bun doesn't. */
const threads = new Set<Thread>()
subscribe("worker_threads", (message) => {
  const { worker } = message as { worker: Thread }
  threads.add(worker)
  worker.once("exit", () => threads.delete(worker))
})
/**
 * Node closes the ports of a thread soon after its end. And the kernel looks after an ended Worker with a timer of at most 250 ms,
 * of which the last one may still run and finds nobody any more.
 */
const CLOSING_MS = 500
async function leftSince(before: string): Promise<string | undefined> {
  // `dispose()` has waited for them.
  if (threads.size > 0) return `${threads.size} threads still run after dispose()`
  await loading
  const until = performance.now() + CLOSING_MS
  while (resources() !== before && performance.now() < until) await sleep(1)
  return resources() === before ? undefined : `left after dispose(): ${resources()}, not ${before}`
}

const ops = {
  names: async (): Promise<string[]> => Array.from(all.keys()),
  /** Answers what is wrong, or nothing. */
  async run(name: string): Promise<string | undefined> {
    const { right, got } = all.get(name)!
    const before = resources()
    const own = (place = new Place())
    const answer = await got(own).then((answer) => JSON.stringify(answer), String)
    await own.runtime.dispose()
    const wanted = JSON.stringify(right)
    return answer === wanted ? leftSince(before) : `got ${answer}, not ${wanted}`
  },
  /** What a program prints, and its status. */
  async start(path: string): Promise<string> {
    const { runtime } = (place = new Place())
    try {
      const { exit, stdout } = await runtime.run(path, [], { cwd: WORK, env: ENV })
      return JSON.stringify([textOf(stdout.bytes), exit?.status])
    } finally {
      await runtime.dispose()
    }
  },
  describe: async (): Promise<string> => JSON.stringify(place?.counts()),
  /** Nobody ends this process. It has to end by itself, once nothing of a runtime is left. */
  leave: async (): Promise<void> => void setTimeout(() => process.disconnect!(), 0),
}
const tell = (answer: Answer): void => void process.send!(answer)
function listen(): void {
  process.on("message", ({ id, op, name }: Question) => {
    ops[op](name).then(
      (value) => tell({ id, value }),
      (error: unknown) => tell({ id, error: String(error) }),
    )
  })
  tell({ id: -1 })
}
if (isMainThread) listen()
else parentPort!.postMessage(await second())
