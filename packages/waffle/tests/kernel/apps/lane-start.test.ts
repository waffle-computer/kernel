/** Programs behind a lane start others that nobody has compiled. Their Worker does that, and must not sleep meanwhile. */
import { afterEach, expect, test } from "bun:test"
import { Handing } from "../../../kernel/lane/handing.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { exited } from "../../../kernel/tables/layout.ts"
import { sceneOf } from "../scene.ts"
import { givesWorkers, type Lanes, openLanes } from "./lane-page.ts"
import { ending, execs, spawns } from "./one-file/programs.ts"
import { auditKernel } from "../audit/kernel.ts"

const HANG_MS = 20_000
const STARTED = "/started"
/** How the program ends that is started. */
const STATUS = 7
/** This one is read in one go. */
const SMALL = 0
const STARTERS = { exec: execs(STARTED), spawn: spawns(STARTED) }

const workers: Worker[] = []
let lanes: Lanes | undefined
afterEach(() => {
  lanes?.close()
  for (const worker of workers.splice(0)) worker.terminate()
})

type Prepare = (lanes: Lanes) => Promise<void>
async function put({ host }: Lanes, path: string, bytes: Uint8Array): Promise<void> {
  const { root } = await sceneOf(host)
  root.put(path, bytes, 0o755)
}
const script = (names: string): Uint8Array => new TextEncoder().encode(`#!${names}\n`)
const KINDS: Readonly<Record<string, Prepare>> = {
  "in a file": (page) => put(page, STARTED, ending(STATUS, SMALL)),
  "in a large file": (page) => put(page, STARTED, ending(STATUS)),
  "that the page vouches for": async (page) => {
    const bytes = ending(STATUS)
    page.vouched.add(await sourceOf(bytes), bytes.length)
    await put(page, STARTED, bytes)
  },
  "that a script names": async (page) => {
    await put(page, "/named", ending(STATUS))
    await put(page, STARTED, script("/named"))
  },
  "of the system": (page) => put(page, STARTED, script("/usr/bin/system")),
}
for (const way of ["exec", "spawn"] as const)
  for (const [kind, prepare] of Object.entries(KINDS))
    test.each(Object.values(Handing))(
      `${way} of a program ${kind}, handed over by the %s`,
      async (handing) => {
        lanes = await openLanes(
          { [way]: STARTERS[way], system: ending(STATUS) },
          [way],
          givesWorkers(workers),
          { handing },
        )
        await prepare(lanes)
        // The second time it is compiled already.
        for (let round = 0; round < 2; round++) {
          const pid = lanes.start(`/usr/bin/${way}`)
          expect(await lanes.ended()).toEqual([pid, exited(STATUS)])
        }
        expect(auditKernel(lanes.kernel)).toEqual([])
      },
      HANG_MS,
    )
