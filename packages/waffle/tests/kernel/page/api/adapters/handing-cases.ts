/** How a program with an adapter gets to the Worker that waits for it: over a port between two Workers, and in WebKit over the page. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { AdapterOptions } from "../../../../../kernel/page/types/programs.ts"
import { ENV, type PageCase, type Place, sleep } from "../case.ts"
import { until } from "../catalog/cases.ts"
import { addScripts, bytesAt, moduleOf } from "./cases.ts"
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

const OWN = "/usr/bin/own"
const STARTS = 3
/** A program that never gets its start ends after this. */
const LOST_MS = 8000
/** Time for a message that should not come. */
const LATE_MS = 100
/** Listens in every way before its program comes, and sends itself what the page sends to hand over an adapter. */
const listening = (channel: string): string => `const told = new BroadcastChannel("${channel}")
self.onmessage = ({ data }) => told.postMessage("onmessage: " + Object.keys(data))
addEventListener("message", ({ data }) => told.postMessage("listener: " + Object.keys(data)))
dispatchEvent(new MessageEvent("message", { data: { ahead: "nothing" } }))
told.postMessage("loaded")
export default () => ({ imports: {} })`
/** What such an adapter hears of its own message, and nothing of the page's. */
const ONLY_ITS_OWN = ["onmessage: ahead", "listener: ahead"]
const ALL_STARTED = Array.from({ length: STARTS }, () => "exited 0")

/** Runs a program with that adapter a few times, each time once its adapter is loaded. Answers how each ended, and what the adapter heard. */
async function startsOf({ runtime }: Place, options?: AdapterOptions): Promise<unknown> {
  const channel = new BroadcastChannel(crypto.randomUUID())
  const heard = new Set<string>()
  let loads = 0
  channel.onmessage = ({ data }) => void (data === "loaded" ? loads++ : heard.add(data))
  runtime.registerAdapter("listening", moduleOf(listening(channel.name)), options)
  const source = () => bytesAt("/tool.wasm")
  await installPrograms(runtime, [
    { name: OWN, programs: [{ path: OWN, adapter: "listening", preload: true, source }] },
  ])
  const ends: string[] = []
  try {
    for (let start = 1; start <= STARTS; start++) {
      await until(() => loads >= start)
      const { exit, stopRequested } = await runtime.run(OWN, [], { deadlineMs: LOST_MS })
      if (stopRequested) return [ends.concat(String(stopRequested)), Array.from(heard)]
      ends.push(`${exit!.kind} ${exit!.code}`)
    }
    await sleep(LATE_MS)
    return [ends, Array.from(heard)]
  } finally {
    channel.close()
  }
}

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
  {
    name: "an adapter that is loaded ahead and listens to its Worker can't take the start of its program, and hears nothing of it",
    right: [ALL_STARTED, ONLY_ITS_OWN],
    got: (place) => startsOf(place),
  },
  {
    name: "such an adapter can't take the port of its program either",
    right: [ALL_STARTED, ONLY_ITS_OWN],
    got: (place) => startsOf(place, { connect() {} }),
  },
]
