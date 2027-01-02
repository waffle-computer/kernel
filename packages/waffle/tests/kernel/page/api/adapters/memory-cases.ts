/** What the page starts while the only memory left is that of programs which have just ended. */
import type { PageCase, Place } from "../case.ts"
import { until } from "../catalog/cases.ts"
import { addScripts, IN_WEBKIT, moduleOf } from "./cases.ts"

const JS = "/usr/bin/js"
const MANY = 30
const ENDED = "exited 0"
const NO_MEMORY = "start-failed 12"
/** Takes every memory that the page has left, and what comes free. Once it is told to stop, it only keeps what it has. */
const HOG = `const held = []
const fill = () => {
  try {
    for (;;) held.push(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  } catch {}
}
fill()
const again = setInterval(fill, 5)
onmessage = () => {
  clearInterval(again)
  postMessage("stopped")
}
postMessage("full")`
/** Runs until the page says so, and then stands still, so Chromium keeps its memory for two seconds. */
const HOLDER = `return new Promise((goOn) => {
  os.port.onmessage = goOn
  os.port.postMessage("here")
}).then(() => os.exit(0))`

const heard = (worker: Worker): Promise<unknown> =>
  new Promise((resolve, reject) => {
    worker.onmessage = resolve
    worker.onerror = ({ message }) => reject(new Error(message))
  })
async function startsAfterMany(place: Place): Promise<unknown> {
  const ports: MessagePort[] = []
  let here = 0
  await addScripts(place, JS, {
    connect({ port }) {
      port.onmessage = () => void here++
      ports.push(port)
    },
  })
  const run = async (script: string): Promise<string> => {
    const { exit } = await place.runtime.run(JS, ["-e", script])
    return `${exit!.kind} ${exit!.code}`
  }
  const holders = Array.from({ length: MANY }, () => run(HOLDER))
  await until(() => here === MANY)
  const hog = new Worker(moduleOf(HOG))
  try {
    await heard(hog)
    const before = await run("0")
    const stopped = heard(hog)
    hog.postMessage("stop")
    await stopped
    for (const port of ports) port.postMessage("go on")
    const ends = new Set(await Promise.all(holders))
    return [before, Array.from(ends), await run("0")]
  } finally {
    hog.terminate()
  }
}

/** WebKit gives as many memories as one asks for. */
export const memoryCases: readonly PageCase[] = IN_WEBKIT
  ? []
  : [
      {
        name: "a program that the page starts waits for the memory of many that have just ended",
        right: [NO_MEMORY, [ENDED], ENDED],
        got: startsAfterMany,
      },
    ]
