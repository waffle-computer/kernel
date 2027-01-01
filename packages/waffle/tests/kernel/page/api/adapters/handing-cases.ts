/** How a program with an adapter gets to the Worker that waits for it: over a port between two Workers, and in WebKit over the page. */
import { ENV, type PageCase, sleep } from "../case.ts"
import { addScripts } from "./cases.ts"
import { block, BUSY_MS, PATIENCE_MS, sharedWords, Word } from "./port-cases.ts"

const JS = "/usr/bin/js"
const OTHER = "/usr/bin/other"
/** Only its errors have a `line`. The runtime asks for something else. */
const IN_WEBKIT = "line" in new Error()
/** Starts the other program when the page says so, and tells when that is over. */
const STARTS_OTHER = `return new Promise((done) => {
  os.port.onmessage = ({ data: words }) => {
    Atomics.wait(words, ${Word.Go}, 0)
    const { pid, fd } = os.start("exec other -e 0")
    os.finish(pid, fd)
    Atomics.store(words, ${Word.Done}, 1)
    done()
  }
})`

/** With how many ports the page sends each Worker its lane, while `work` runs. */
async function portsWith(work: () => Promise<unknown>): Promise<number[]> {
  const { prototype } = Worker
  const { postMessage } = prototype
  const ports: number[] = []
  prototype.postMessage = function (this: Worker, message: object, moved: Transferable[] = []) {
    if ("lane" in message) ports.push(moved.length)
    postMessage.call(this, message, { transfer: moved })
  } as typeof postMessage
  try {
    await work()
  } finally {
    prototype.postMessage = postMessage
  }
  return ports
}

export const handingCases: readonly PageCase[] = [
  {
    name: "each Worker for a program has a port to the one that answers, but none in WebKit, where the page could stand still when both end",
    right: ["x\n", [IN_WEBKIT ? 0 : 1]],
    async got(place) {
      let out = ""
      const ports = await portsWith(async () => {
        await addScripts(place, JS)
        out = (await place.sh(`js -e 'os.write("x\\n")'`)).out
      })
      return [out, Array.from(new Set(ports))]
    },
  },
  {
    name: "a program starts in a Worker that waits while the page is busy, but in WebKit only after that",
    right: !IN_WEBKIT,
    async got(place) {
      const words = sharedWords()
      const ready = Promise.withResolvers<void>()
      await addScripts(place, OTHER)
      // Then it is compiled, and the next Worker waits for it.
      await place.sh("other -e 0")
      await addScripts(place, JS, {
        connect({ port }) {
          port.postMessage(words)
          ready.resolve()
        },
      })
      const running = place.runtime.run(JS, ["-e", STARTS_OTHER], { env: ENV })
      await ready.promise
      // That Worker is loading, and needs the page for it.
      await sleep(BUSY_MS)
      const isOver = (): boolean => Atomics.load(words, Word.Done) === 1
      Atomics.store(words, Word.Go, 1)
      Atomics.notify(words, Word.Go)
      block(IN_WEBKIT ? BUSY_MS : PATIENCE_MS, isOver)
      const wasOver = isOver()
      await running
      return wasOver
    },
  },
]
