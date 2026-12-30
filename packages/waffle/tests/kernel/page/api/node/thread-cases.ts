/**
 * What the kernel takes for granted about its Workers, for threads of Node and Bun: how messages and errors come, and that a free
 * lock proves the end of its holder.
 */
import { LockTable, locksFrom } from "../../../../../kernel/node/locks.ts"
import { HostWorker } from "../../../../../kernel/node/thread.ts"
import { tellClock } from "../../../../../kernel/worker/page-clock.ts"
import { isTaken, whenReleased } from "../../../../../store/disk/web-locks.ts"
import { type PageCase, type Place, sleep } from "../case.ts"

const LOCK = "life"
/** Long enough for a message that must not come. */
const MOMENT_MS = 50
const GOES_ON = 0
const COUNT = 1

interface Scene {
  readonly worker: HostWorker
  readonly table: LockTable
  /** All that the page has heard, in its order. */
  readonly heard: string[]
  /** Settled when it has heard so many things. */
  hears(count: number): Promise<void>
}
/** The address of a module with this code. Bun would take what follows a dot for the ending of a file's name. */
export const moduleOf = (code: string): string =>
  `data:text/javascript,${encodeURIComponent(code).replaceAll(".", "%2E")}`
/** `code` is the module of the Worker. It may use only what a browser's Worker has. */
const threadOf = (code: string, { ask }: LockTable): HostWorker =>
  new HostWorker(moduleOf(code), ask)
function sceneOf(code: string): Scene {
  const table = new LockTable()
  const worker = threadOf(code, table)
  const heard: string[] = []
  worker.onmessage = ({ data }) => void heard.push(String(data))
  worker.onerror = ({ message }) => void heard.push(`error ${message}`)
  const hears = async (count: number): Promise<void> => {
    while (heard.length < count) await sleep(1)
  }
  return { worker, table, heard, hears }
}
/** Ends the case's own runtime, which these don't need, and the thread afterwards. */
async function withThread(
  place: Place,
  code: string,
  work: (scene: Scene) => Promise<unknown>,
): Promise<unknown> {
  await place.runtime.dispose()
  const scene = sceneOf(code)
  try {
    return await work(scene)
  } finally {
    scene.worker.terminate()
    await scene.worker.exited
  }
}

export const threadCases: readonly PageCase[] = [
  {
    name: "messages keep their order both ways, and wait for a module that is still loading",
    right: ["started", "got one", "got two"],
    got: (place) =>
      withThread(
        place,
        `await new Promise((resolve) => setTimeout(resolve, 30))
         onmessage = ({ data }) => postMessage("got " + data)
         postMessage("started")`,
        async ({ worker, heard, hears }) => {
          worker.postMessage("one")
          worker.postMessage("two")
          await hears(3)
          return heard
        },
      ),
  },
  {
    name: "bytes that are sent away are gone here and there afterwards, and come back whole",
    right: [0, "3 bytes"],
    got: (place) =>
      withThread(
        place,
        `onmessage = ({ data }) => postMessage(data.length + " bytes")`,
        async ({ worker, heard, hears }) => {
          const bytes = new Uint8Array(3)
          worker.postMessage(bytes, [bytes.buffer])
          await hears(1)
          return [bytes.length, heard[0]]
        },
      ),
  },
  {
    name: "who listens first hears first, and can keep a message from the next one",
    right: ["for all"],
    async got(place) {
      await place.runtime.dispose()
      // As the kernel does it: the clock listens before the page does.
      const worker = threadOf(
        `postMessage({ clock: new SharedArrayBuffer(16) }); postMessage("for all")`,
        new LockTable(),
      )
      const heard: unknown[] = []
      tellClock(worker)
      worker.onmessage = ({ data }) => void heard.push(data)
      while (!heard.includes("for all")) await sleep(1)
      worker.terminate()
      await worker.exited
      return heard
    },
  },
  {
    name: "an error that nobody catches is told, and the thread goes on",
    right: ["error RangeError: out of memory", "error Error: rejected", "still here"],
    got: (place) =>
      withThread(
        place,
        `setTimeout(() => { throw new RangeError("out of memory") }, 0)
         setTimeout(() => void Promise.reject(new Error("rejected")), 10)
         onmessage = () => postMessage("still here")`,
        async ({ worker, heard, hears }) => {
          // Errors and messages arrive on different ports.
          await hears(2)
          worker.postMessage("ping")
          await hears(3)
          return heard
        },
      ),
  },
  {
    name: "an error that the Worker expects is not told",
    right: ["expected Error: known", "end"],
    got: (place) =>
      withThread(
        place,
        `addEventListener("error", (event) => {
           event.preventDefault()
           postMessage("expected " + event.error)
         })
         setTimeout(() => { throw new Error("known") }, 0)
         onmessage = () => postMessage("end")`,
        async ({ worker, heard, hears }) => {
          await hears(1)
          worker.postMessage("ping")
          await hears(2)
          return heard
        },
      ),
  },
  {
    name: "a module that can't be loaded is an error",
    right: true,
    got: (place) =>
      withThread(place, `import "file:///nowhere/module.js"`, async ({ heard, hears }) => {
        await hears(1)
        return heard[0]!.startsWith("error ")
      }),
  },
  {
    name: "a thread that ends by itself is an error, but one with a lock is only missed by who waits for that",
    right: { without: ["error the thread has ended with status 3"], with: ["held"] },
    async got(place) {
      const without = await withThread(place, "process.exit(3)", async ({ worker, heard }) => {
        await worker.exited
        return heard
      })
      const code = `void navigator.locks.request("${LOCK}", {}, () => {
        postMessage("held")
        onmessage = () => process.exit(3)
        return new Promise(() => {})
      })`
      const withLock = await withThread(place, code, async ({ worker, table, heard, hears }) => {
        await hears(1)
        const released = whenReleased(locksFrom(table.ask), LOCK)
        worker.postMessage("exit")
        await released
        return heard
      })
      return { without, with: withLock }
    },
  },
  {
    name: "nothing is heard of a thread any more once it was told to end",
    right: { before: 0, after: 0 },
    got: (place) =>
      withThread(place, `setInterval(() => postMessage("again"), 0)`, async (scene) => {
        await scene.hears(3)
        scene.worker.terminate()
        const said = scene.heard.length
        await sleep(MOMENT_MS)
        const before = scene.heard.length - said
        await scene.worker.exited
        await sleep(MOMENT_MS)
        return { before, after: scene.heard.length - said }
      }),
  },
  {
    name: "a lock is taken as long as its thread changes memory, and free afterwards",
    right: { isTaken: true, hasEnded: true, changes: 0, isTakenAfterwards: false },
    got: (place) =>
      withThread(
        place,
        `onmessage = async ({ data: words }) => {
           await new Promise((held) => navigator.locks.request("${LOCK}", {}, () => (held(), new Promise(() => {}))))
           postMessage("held")
           while (Atomics.load(words, ${GOES_ON}) === 0) Atomics.add(words, ${COUNT}, 1)
         }`,
        async ({ worker, table, hears }) => {
          const locks = locksFrom(table.ask)
          const words = new Int32Array(new SharedArrayBuffer(8))
          worker.postMessage(words)
          await hears(1)
          const taken = await isTaken(locks, LOCK)
          const gone = whenReleased(locks, LOCK)
          let isOver = false
          void worker.exited.then(() => (isOver = true))
          worker.terminate()
          await gone
          const hasEnded = isOver
          const count = Atomics.load(words, COUNT)
          await sleep(MOMENT_MS)
          const changes = Atomics.load(words, COUNT) - count
          return {
            isTaken: taken,
            hasEnded,
            changes,
            isTakenAfterwards: await isTaken(locks, LOCK),
          }
        },
      ),
  },
  {
    name: "a thread that ends in its sleep gives back its lock, and the one that it waited for goes to the next",
    right: ["held", "next"],
    got: (place) =>
      withThread(
        place,
        `const words = new Int32Array(new SharedArrayBuffer(4))
         void navigator.locks.request("other", {}, () => {})
         void navigator.locks.request("${LOCK}", {}, () => {
           postMessage("held")
           Atomics.wait(words, 0, 0)
         })`,
        async ({ worker, table, heard, hears }) => {
          const locks = locksFrom(table.ask)
          const mine = Promise.withResolvers<void>()
          void locks.request("other", {}, () => mine.promise)
          await hears(1)
          // The thread asked for "other" on the same port before it got its own lock.
          const next = locks.request("other", {}, () => "next")
          worker.terminate()
          await whenReleased(locks, LOCK)
          mine.resolve()
          return heard.concat(await next)
        },
      ),
  },
]
