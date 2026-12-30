/**
 * Workers that are ended while they compute and messages wait in them. WebKit goes on with the messages of the same turn then, and can
 * crash the whole page over them.
 */
import type { Runtime } from "../../../../../runtime.ts"
import { addScripts } from "../adapters/cases.ts"
import { ENV, type PageCase } from "../case.ts"
import { sh } from "./in-page.ts"
import { until } from "./tools.ts"

const JS = "/usr/bin/js"
const TIMES = 3
/** These have the line that prevents it. The Workers for programs with JavaScript read every global, see `kernel/lane/realm.ts`. */
const PROTECTED = ["/worker.js", "/lane-worker.js", "/display-worker.js"]
/** What a Worker counts in memory that the page can see: its steps, and the messages that it has posted and begun with. */
const Count = { Steps: 0, Posted: 1, Heard: 2, COUNT: 3 } as const
const BYTES = Count.COUNT * Int32Array.BYTES_PER_ELEMENT
/** Until a Worker has begun, and how long one that computes may take for a step on a busy computer. */
const BEGIN_MS = 30_000
const STEP_MS = 5_000

/** Computes for ever after the first of three messages that come in one turn. The work has to follow an `await`. */
const computing = (say: string): string => `
  const counts = new Int32Array(new SharedArrayBuffer(${BYTES}))
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = async () => {
    Atomics.add(counts, ${Count.Heard}, 1)
    await undefined
    for (;;) Atomics.add(counts, ${Count.Steps}, 1)
  }
  for (let i = 0; i < 3; i++) {
    port2.postMessage(i)
    Atomics.add(counts, ${Count.Posted}, 1)
  }
  ${say}(counts)`

/** What the page knows of a Worker. */
interface Seen {
  counts?: Int32Array
  /** Whoever should compute has ended or failed instead. */
  isOver?: boolean
}
/**
 * Answers in the turn in which the page has seen a step, while a message still waits. So whoever ends the Worker then ends one
 * that computes.
 */
async function untilComputing(seen: Seen): Promise<void> {
  const steps = (): number => (seen.counts ? Atomics.load(seen.counts, Count.Steps) : 0)
  await until(() => seen.isOver === true || steps() !== 0, BEGIN_MS)
  const before = steps()
  const end = performance.now() + STEP_MS
  while (!seen.isOver && steps() === before && performance.now() < end);
  if (seen.isOver || steps() === before) throw new Error(`nothing computes after ${before} steps`)
  const [posted, heard] = [Count.Posted, Count.Heard].map((at) => Atomics.load(seen.counts!, at))
  if (posted! <= heard!) throw new Error(`no message waits: ${posted} posted, ${heard} begun`)
}

/** Ends a Worker that has loaded this file of the runtime. */
async function endOne(path: string): Promise<void> {
  const text = `import "${new URL(path, location.href).href}"\n${computing("postMessage")}`
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
  const worker = new Worker(url, { type: "module" })
  const seen: Seen = {}
  worker.addEventListener("message", ({ data }) => (seen.counts = data))
  worker.addEventListener("error", () => (seen.isOver = true))
  try {
    await untilComputing(seen)
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}
/** Answers how the program ended. */
async function killOne(runtime: Runtime, seen: Seen, script: string): Promise<string> {
  const command = runtime.spawn(JS, ["-e", script], { env: ENV })
  command.result.then(
    () => (seen.isOver = true),
    () => (seen.isOver = true),
  )
  await untilComputing(seen)
  const { exit } = await command.kill()
  return `${exit?.kind} ${exit?.code}`
}

const killCase: PageCase = {
  name: "a page lives on when it kills programs that compute while messages wait in them",
  right: [Array(TIMES).fill("signaled 9"), "lives\n"],
  async got(place) {
    const { runtime } = place
    let seen: Seen = {}
    await addScripts(place, JS, {
      connect: ({ port }) => (port.onmessage = ({ data }) => (seen.counts = data)),
    })
    const script = `${computing("os.port.postMessage")}\nreturn new Promise(() => {})`
    const ends: string[] = []
    for (let i = 0; i < TIMES; i++) {
      seen = {}
      ends.push(await killOne(runtime, seen, script))
    }
    return [ends, await sh(runtime, "echo lives")]
  },
}
const endCase = (path: string): PageCase => ({
  name: `a page lives on when it ends a Worker with ${path} that computes while messages wait in it`,
  right: "lives\n",
  async got({ runtime }) {
    for (let i = 0; i < TIMES; i++) await endOne(path)
    return sh(runtime, "echo lives")
  },
})
export const waitingCases: readonly PageCase[] = [killCase].concat(PROTECTED.map(endCase))
