/** Programs with an adapter that a page loads before anybody runs them. */
import { type PageCase, Place, sleep, textOf } from "../case.ts"
import { builtProgram, until, Watch, withOptions } from "../catalog/cases.ts"
import { LATE_ADAPTER, SCRIPTS } from "./asked.ts"
import { bytesAt, endOf, LANE_WORKERS, lanesIn, moduleOf } from "./cases.ts"

const JS = "/usr/bin/js"
const SAYS = ["-e", "os.write('here\\n')"]
const LAST_LOOK_MS = 300
const ROUNDS = 4
/** An adapter that adds nothing. */
const NOTHING = "export default () => ({ imports: {} })"
const LOOK_MS = 5
/** `tool` under another name. */
const OWN = "/usr/bin/own"
/** How it ends when its adapter adds nothing. */
const STARTED = "exited 0"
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
/** Registers `tool` with an adapter, and settles when it could start. Answers how to take both back. */
async function loadAhead(
  { runtime }: Place,
  path: string,
  adapter: string,
): Promise<() => Promise<void>> {
  const loaded = Promise.withResolvers<void>()
  const freeName = runtime.registerAdapter("own", adapter)
  const takeBack = runtime.registerProgram(path, {
    adapter: "own",
    preload: true,
    source: () => bytesAt("/tool.wasm"),
    onLoad: ({ kind }) => kind === "loaded" && loaded.resolve(),
  })
  await loaded.promise
  return async () => {
    freeName()
    await takeBack()
  }
}
/** The Workers for one program each that nobody has ended. */
const runnersIn = ({ workers }: Watch): number => {
  const { href } = new URL("/runner.js", location.href)
  return Array.from(workers.values()).filter((url) => url === href).length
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
          await until(() => lanesIn(watch).length === LANE_WORKERS.length)
          const there = lanesIn(watch)
          const states = seen.states.slice()
          return [there, states, await say(own), await say(own), seen.loads]
        })
      } finally {
        watch.stop()
      }
    },
  },
  {
    name: "the adapter of such a program is loaded before each start, by the Worker that waits for it",
    right: [1, STARTED, 2, STARTED, 3],
    async got(place) {
      const channel = new BroadcastChannel(crypto.randomUUID())
      let loads = 0
      channel.onmessage = () => void loads++
      const tells = `new BroadcastChannel("${channel.name}").postMessage("loaded")
        export default () => ({ imports: {} })`
      const seen: unknown[] = []
      try {
        await loadAhead(place, OWN, moduleOf(tells))
        for (let start = 1; start <= 2; start++) {
          await until(() => loads >= start)
          seen.push(loads, await endOf(place, OWN))
        }
        await until(() => loads >= 3)
        return seen.concat(loads)
      } finally {
        channel.close()
      }
    },
  },
  {
    name: "a program starts although its adapter could not be loaded ahead, when the server has it by then",
    right: ["1", STARTED, []],
    async got(place) {
      const heard: string[] = []
      const onError = (error: unknown): void => void heard.push(String(error))
      const adapter = `${LATE_ADAPTER}${crypto.randomUUID()}`
      const asked = async (): Promise<string> => (await fetch(`${adapter}.txt`)).text()
      return withOptions(place, { onError }, async (own) => {
        await loadAhead(own, OWN, `${adapter}.js`)
        while ((await asked()) === "0") await sleep(LOOK_MS)
        // The Worker hears of it a little later than the server.
        await sleep(LAST_LOOK_MS)
        return [await asked(), await endOf(own, OWN), heard]
      })
    },
  },
  {
    name: "a Worker waits for the programs of an adapter only until the page takes them back, however often it registers them",
    right: Array.from({ length: ROUNDS }, () => [1, STARTED, 1, 0]),
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      const seen: unknown[] = []
      try {
        return await withOptions(place, {}, async (own) => {
          for (let round = 0; round < ROUNDS; round++) {
            const takeBack = await loadAhead(own, OWN, moduleOf(NOTHING))
            await sleep(LAST_LOOK_MS)
            const before = runnersIn(watch)
            const end = await endOf(own, OWN)
            await sleep(LAST_LOOK_MS)
            const after = runnersIn(watch)
            await takeBack()
            await sleep(LAST_LOOK_MS)
            seen.push([before, end, after, runnersIn(watch)])
          }
          return seen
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
