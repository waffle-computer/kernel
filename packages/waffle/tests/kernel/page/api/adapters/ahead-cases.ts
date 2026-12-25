/** Programs with an adapter that a page loads before anybody runs them. */
import { type PageCase, Place, sleep, textOf } from "../case.ts"
import { builtProgram, until, Watch, withOptions } from "../catalog/cases.ts"
import { SCRIPTS } from "./asked.ts"

const JS = "/usr/bin/js"
const SAYS = ["-e", "os.write('here\\n')"]
const LANE_WORKERS = ["/lane-worker.js", "/runner.js"]
const LAST_LOOK_MS = 300
/** The end comes at these times after such a program was registered: before anything is there, while it loads, and once it has. */
const MOMENTS_MS = [0, 20, 60, 150, 400]

/** Registers `jsguest` so that it loads ahead. Tells how often it was asked for, and what the page heard of it. */
async function registerAhead({ runtime }: Place) {
  const { bytes, receipt } = await builtProgram("jsguest")
  const seen = { loads: 0, states: [] as string[] }
  runtime.registerAdapter("scripts", new URL(SCRIPTS, location.href))
  runtime.registerProgram(JS, {
    adapter: "scripts",
    preload: true,
    prepared: receipt,
    source: () => (seen.loads++, bytes),
    onLoad: ({ kind }) => void seen.states.push(kind),
  })
  return seen
}
const say = async ({ runtime }: Place): Promise<string> =>
  textOf((await runtime.run(JS, SAYS)).stdout.bytes)

export const aheadCases: readonly PageCase[] = [
  {
    name: "a program with an adapter that is loaded ahead has its Workers before its first start, and starts again and again",
    right: [LANE_WORKERS, ["preparing", "loaded"], "here\n", "here\n", 1],
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      try {
        return await withOptions(place, {}, async (own) => {
          const seen = await registerAhead(own)
          await until(() => seen.states.includes("loaded"))
          await until(() => LANE_WORKERS.every((url) => watch.urls.includes(url)))
          const there = LANE_WORKERS.filter((url) => watch.urls.includes(url))
          const states = seen.states.slice()
          return [there, states, await say(own), await say(own), seen.loads]
        })
      } finally {
        watch.stop()
      }
    },
  },
  {
    name: "a runtime that ends while such a program is loaded ahead leaves no Worker and no timer",
    right: MOMENTS_MS.map(() => [0, 0]),
    async got(place) {
      await place.runtime.dispose()
      const left: (readonly number[])[] = []
      for (const ms of MOMENTS_MS) {
        const watch = new Watch()
        try {
          const own = new Place()
          await registerAhead(own)
          await sleep(ms)
          await own.runtime.dispose()
          await sleep(LAST_LOOK_MS)
          left.push([watch.workers.size, watch.timers.size])
        } finally {
          watch.stop()
        }
      }
      return left
    },
  },
]
