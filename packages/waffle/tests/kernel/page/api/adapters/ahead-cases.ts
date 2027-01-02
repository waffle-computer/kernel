/** Programs with an adapter that a page loads before anybody runs them. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { AdapterOptions } from "../../../../../kernel/page/types/programs.ts"
import { type PageCase, Place, sleep, textOf } from "../case.ts"
import { builtProgram, until, Watch, withOptions } from "../catalog/cases.ts"
import { HELD_ADAPTER, LATE_ADAPTER, SCRIPTS } from "./asked.ts"
import { bytesAt, endOf, LANE_WORKERS, lanesIn, moduleOf, REFUSED } from "./cases.ts"

const JS = "/usr/bin/js"
const SAYS = ["-e", "os.write('here\\n')"]
const LAST_LOOK_MS = 300
const ROUNDS = 4
/** An adapter that adds nothing. */
const NOTHING = "export default () => ({ imports: {} })"
const LOOK_MS = 5
/** `tool` under another name. */
const OWN = "/usr/bin/own"
const OTHER = "/usr/bin/other"
/** How it ends when its adapter adds nothing. */
const STARTED = "exited 0"
/** The end comes at these times after such a program was registered: before anything is there, while it loads, and once it has. */
const MOMENTS_MS = [0, 20, 60, 150, 400]

/** Registers `jsguest` so that it loads ahead. Tells how often it was asked for, and what the page heard of it. */
async function registerAhead({ runtime }: Place) {
  const { bytes, receipt } = await builtProgram("jsguest")
  const seen = { loads: 0, states: [] as string[] }
  runtime.registerAdapter("scripts", new URL(SCRIPTS, location.href))
  const program = {
    path: JS,
    adapter: "scripts",
    preload: true,
    prepared: receipt,
    source: () => (seen.loads++, bytes),
  }
  await installPrograms(runtime, [{ name: "js", programs: [program] }], {
    onLoad: (_, { kind }) => void seen.states.push(kind),
  })
  return seen
}
/** Registers `tool` with an adapter, and settles when it could start. Answers how to take both back. */
async function loadAhead(
  { runtime }: Place,
  path: string,
  adapter: string,
  options?: AdapterOptions,
): Promise<() => Promise<void>> {
  const loaded = Promise.withResolvers<void>()
  const name = `adapter of ${path}`
  const freeName = runtime.registerAdapter(name, adapter, options)
  const program = { path, adapter: name, preload: true, source: () => bytesAt("/tool.wasm") }
  const { dispose } = await installPrograms(runtime, [{ name, programs: [program] }], {
    onLoad: (_, { kind }) => kind === "loaded" && loaded.resolve(),
  })
  await loaded.promise
  return async () => {
    freeName()
    await dispose()
  }
}
/** The Workers for one program each that nobody has ended. */
const runnersIn = ({ workers }: Watch): number => {
  const { href } = new URL("/runner.js", location.href)
  return Array.from(workers.values()).filter((url) => url === href).length
}
/** How often the server was asked for one of the late adapters. */
const asksFor = async (adapter: string): Promise<string> => (await fetch(`${adapter}.txt`)).text()
/** Settled when a Worker has begun to load it. */
async function untilAsked(adapter: string): Promise<void> {
  while ((await asksFor(adapter)) === "0") await sleep(LOOK_MS)
}
const say = async ({ runtime }: Place): Promise<string> =>
  textOf((await runtime.run(JS, SAYS)).stdout.bytes)

/** From here on the browser's hashes come only once they are let go. */
function holdHashes() {
  const { subtle } = crypto
  const { digest } = subtle
  const [asked, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  subtle.digest = async (...given) => {
    asked.resolve()
    await held.promise
    return digest.apply(subtle, given)
  }
  const letGo = (): void => {
    subtle.digest = digest
    held.resolve()
  }
  return { asked: asked.promise, letGo }
}

export const aheadCases: readonly PageCase[] = [
  {
    name: "two packages share the waiting Worker until the last program goes",
    right: [1, 1, STARTED, 0],
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      try {
        return await withOptions(place, {}, async (own) => {
          const { runtime } = own
          const adapter = "shared"
          runtime.registerAdapter(adapter, moduleOf(NOTHING))
          const wasm = new URL("/tool.wasm", location.href)
          const install = (path: string) =>
            runtime.programs.preload({ name: path, programs: [{ path, adapter, wasm }] })
          await install(OWN)
          await install(OTHER)
          await until(() => runnersIn(watch) > 0)
          const before = runnersIn(watch)
          await runtime.programs.get(OWN)!.remove()
          const after = runnersIn(watch)
          const end = await endOf(own, OTHER)
          await runtime.programs.get(OTHER)!.remove()
          await until(() => runnersIn(watch) === 0)
          return [before, after, end, runnersIn(watch)]
        })
      } finally {
        watch.stop()
      }
    },
  },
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
      return withOptions(place, { onError }, async (own) => {
        await loadAhead(own, OWN, `${adapter}.js`)
        await untilAsked(adapter)
        // The Worker hears of it a little later than the server.
        await sleep(LAST_LOOK_MS)
        return [await asksFor(adapter), await endOf(own, OWN), heard]
      })
    },
  },
  {
    name: "a program that starts while its adapter is loaded ahead asks for it again only once that has failed, and runs",
    right: ["1", STARTED, []],
    async got(place) {
      const heard: string[] = []
      const onError = (error: unknown): void => void heard.push(String(error))
      const adapter = `${HELD_ADAPTER}${crypto.randomUUID()}`
      return withOptions(place, { onError }, async (own) => {
        await loadAhead(own, OWN, `${adapter}.js`)
        await untilAsked(adapter)
        const end = endOf(own, OWN)
        // Its Worker has the program by then, and waits for the first answer.
        await sleep(LAST_LOOK_MS)
        const asked = await asksFor(adapter)
        await fetch(`${adapter}.go`)
        return [asked, await end, heard]
      })
    },
  },
  {
    name: "while the adapter doesn't come, a program ends at its own limit, or when its `connect` fails, and later the next one starts",
    right: ["deadline", REFUSED, STARTED],
    async got(place) {
      const [slow, refusing] = [1, 2].map(() => `${HELD_ADAPTER}${crypto.randomUUID()}`)
      const connect = (): never => {
        throw new Error("not today")
      }
      return withOptions(place, { onError() {} }, async (own) => {
        await loadAhead(own, OWN, `${slow}.js`)
        await loadAhead(own, OTHER, `${refusing}.js`, { connect })
        await Promise.all([untilAsked(slow!), untilAsked(refusing!)])
        const { stopRequested } = await own.runtime.run(OWN, [], { deadlineMs: LAST_LOOK_MS })
        const refused = await endOf(own, OTHER)
        // WebKit has one request for all Workers of a page that ask for the same address, so the next one waits for that answer too.
        await fetch(`${slow}.go`)
        return [stopRequested, refused, await endOf(own, OWN)]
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
    right: MOMENTS_MS.map(() => [0, []]),
    async got(place) {
      await place.runtime.dispose()
      const left: unknown[] = []
      for (const ms of MOMENTS_MS) {
        const watch = new Watch()
        try {
          const own = new Place()
          await registerAhead(own)
          await sleep(ms)
          await own.runtime.dispose()
          await sleep(LAST_LOOK_MS)
          left.push([watch.workers.size, Array.from(watch.timers.values())])
        } finally {
          watch.stop()
        }
      }
      return left
    },
  },
  {
    name: "a runtime that ends while the browser hashes its programs leaves no Worker and no timer",
    right: [0, []],
    async got(place) {
      await place.runtime.dispose()
      const watch = new Watch()
      const hashes = holdHashes()
      try {
        const own = new Place()
        await hashes.asked
        await own.runtime.dispose()
        await sleep(LAST_LOOK_MS)
        return [watch.workers.size, Array.from(watch.timers.values())]
      } finally {
        hashes.letGo()
        watch.stop()
      }
    },
  },
]
