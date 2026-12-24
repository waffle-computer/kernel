/** Programs behind a lane start others that nobody has compiled. Their Worker does that, and must not sleep meanwhile. */
import { afterEach, expect, test } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { tellClock } from "../../../kernel/worker/page-clock.ts"
import { exited } from "../core.ts"
import { type Lanes, openLanes, type Plan } from "./lane-page.ts"
import { ending, execs, spawns } from "./lane-programs.ts"

const HANG_MS = 20_000
const STARTED = "/started"
/** How the program ends that is started. */
const STATUS = 7
/** Small ones are often through before their Worker could sleep. */
const LARGE = 300 * 1024
const STARTERS = { exec: execs(STARTED), spawn: spawns(STARTED) }

const workers: Worker[] = []
let lanes: Lanes | undefined
afterEach(() => {
  lanes?.close()
  for (const worker of workers.splice(0)) worker.terminate()
})
const plan: Plan = {
  compiled: ({ send }, compiled) => send({ compiled }),
  wanted: ({ send }, number, init) => {
    const runner = new Worker(new URL("./lane-runner.ts", import.meta.url))
    workers.push(runner)
    tellClock(runner)
    runner.onerror = () => send({ lost: number })
    runner.postMessage(init, [init.port])
  },
}

type Prepare = (lanes: Lanes) => Promise<void> | void
const put = ({ host }: Lanes, path: string, bytes: Uint8Array): void =>
  host.files.putNow(path, bytes, 0o755)
const script = (names: string): Uint8Array => new TextEncoder().encode(`#!${names}\n`)
const KINDS: Readonly<Record<string, Prepare>> = {
  "in a file": (page) => put(page, STARTED, ending(STATUS)),
  "in a large file": (page) => put(page, STARTED, ending(STATUS, LARGE)),
  "that the page vouches for": async (page) => {
    const bytes = ending(STATUS, LARGE)
    page.vouched.add(await sourceOf(bytes), bytes.length)
    put(page, STARTED, bytes)
  },
  "that a script names": (page) => {
    put(page, "/named", ending(STATUS, LARGE))
    put(page, STARTED, script("/named"))
  },
  "of the system": (page) => put(page, STARTED, script("/usr/bin/system")),
}
for (const way of ["exec", "spawn"] as const)
  for (const [kind, prepare] of Object.entries(KINDS))
    test(
      `${way} of a program ${kind}`,
      async () => {
        lanes = await openLanes(
          { [way]: STARTERS[way], system: ending(STATUS, LARGE) },
          [way],
          plan,
        )
        await prepare(lanes)
        // The second time it is compiled already.
        for (let round = 0; round < 2; round++) {
          const pid = lanes.start(`/usr/bin/${way}`)
          expect(await lanes.ended()).toEqual([pid, exited(STATUS)])
        }
        expect(lanes.kernel.audit()).toEqual([])
      },
      HANG_MS,
    )
