/** Marks and ends one Worker after the other while they all make fast calls, and starts a new one with the same number. */
import { SharedStore } from "../../../files/src/shared/shared-store.ts"
import { Undertaker } from "../../burial.ts"
import { Files } from "../../files.ts"
import { Kernel, WaitFor } from "../../kernel/kernel.ts"
import { MAX_WORKERS, P, PAGE_OWNER } from "../../kernel/layout.ts"
import { Count, lockOf, type Start, STORE } from "./words.ts"

const WORKERS = 5
const HELD_MS = 0.3
/** So long the browser takes to end a Worker at least. */
const LATE_MS = 2
const REST_MS = 4
const BYTES = STORE.base * Int32Array.BYTES_PER_ELEMENT + STORE.bytes
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function run(ms: number): Promise<Record<string, unknown>> {
  const memory = new SharedArrayBuffer(BYTES)
  const shared = new SharedArrayBuffer(Count.WORDS * Int32Array.BYTES_PER_ELEMENT)
  const counts = new Int32Array(shared)
  SharedStore.format(memory, STORE, false)
  const kernel = new Kernel(memory, STORE, PAGE_OWNER)
  const files = new Files(memory, STORE, PAGE_OWNER + 1)
  files.lock.mayPark = kernel.mutex.mayPark = false
  const undertaker = new Undertaker(kernel, files)
  const host = kernel.createHost(MAX_WORKERS - 1)
  kernel.pipe(host, false)
  const out = new Int32Array(16)
  const workers: Worker[] = []
  const start = async (number: number): Promise<void> => {
    const row = await kernel.whenTaken(() => kernel.fork(host))
    if (row < 0) throw new Error(`no process: ${row}`)
    await kernel.whenTaken(() => kernel.setProc(row, P.Worker, number))
    const worker = new Worker(new URL("./worker.js", location.href), { type: "module" })
    const began = new Promise((resolve, reject) => {
      worker.onmessage = resolve
      worker.onerror = (event) => reject(new Error(event.message))
    })
    worker.postMessage({ memory, counts: shared, number, row, heldMs: HELD_MS } satisfies Start)
    await began
    worker.onerror = (event) => void (event.message.includes("told to stop") || failures.push(event.message))
    workers[number] = worker
  }
  const failures: string[] = []
  for (let number = 0; number < WORKERS; number++) await start(number)
  let [ended, held] = [0, 0]
  const end = performance.now() + ms
  /** One Worker after the other under the same number. */
  const endAll = async (number: number): Promise<void> => {
    while (performance.now() < end && failures.length === 0) {
      await sleep(Math.random() * REST_MS)
      const worker = workers[number]!
      const late = { terminate: () => void setTimeout(() => worker.terminate(), LATE_MS) } as unknown as Worker
      const gone = navigator.locks.request(lockOf(number), () => undefined) as Promise<undefined>
      const burial = await undertaker.condemn({ worker: late, number, gone })
      worker.terminate()
      ended++
      held += Number(burial.held)
      await kernel.whenTaken(() => kernel.wait(host, WaitFor.Any, 0, false, out))
      failures.push(...(await kernel.auditLive()))
      await start(number)
    }
  }
  await Promise.all(workers.map((_, number) => endAll(number)))
  for (const worker of workers) worker.terminate()
  const [calls, won, taken, without, refused] = Array.from(counts)
  return { ended, held, won, taken, without, refused, calls, failures: failures.slice(0, 5) }
}
Object.assign(globalThis, { run })
