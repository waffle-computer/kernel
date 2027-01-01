/**
 * A program behind a lane starts an ordinary one, and the Worker that takes it gets no memory from the engine. Nobody can give it
 * back: no program begins in the Worker that answers lanes.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { exited, Signal, signaled } from "../../../kernel/tables/layout.ts"
import type { SlotLimits } from "../../../kernel/worker/instances/slots.ts"
import { auditKernel } from "../audit/kernel.ts"
import { fullEngine } from "../worker/full-engine.ts"
import { givesWorkers, type Lanes, openLanes } from "./lane-page.ts"
import { ending, execs, spawns } from "./one-file/programs.ts"

const HANG_MS = 20_000
const RAN = 7
const ORDINARY = "/usr/bin/ordinary"
/** Nothing is kept there, nor made ahead. */
const NOTHING: SlotLimits = { slots: 0, pages: 0, grown: 0, own: 0 }
/** The page gives the Worker in this thread the command, and then the one for lanes gives it what the command starts. */
const JOBS = 2
/** What a program that gets no memory makes of whoever starts it. `posix_spawn` has a parent, which ends with the number of the signal. */
const WAYS = [
  ["exec", execs(ORDINARY), signaled(Signal.KILL)],
  ["spawn", spawns(ORDINARY), exited(Signal.KILL)],
] as const

/** That of the Worker in this thread. The one for lanes has its own. */
const engine = fullEngine({ beforeAll, afterEach, afterAll })
const workers: Worker[] = []
let lanes: Lanes | undefined
afterEach(() => {
  lanes?.close()
  for (const worker of workers.splice(0)) worker.terminate()
})

/** No Worker has kept anything, nor does one wait. */
function isWhole({ host, kernel }: Lanes): void {
  expect(host.counters.returned).toBe(0)
  expect(auditKernel(kernel)).toEqual([])
  host.slots.makeRoom()
  expect([host.kernel.memoryHeld(), host.kernel.memoriesHeld()]).toEqual([0, 0])
}
/** One start went well by then, so each Worker has compiled both programs. */
async function openStarter(way: string, starter: Uint8Array): Promise<Lanes> {
  const programs = { [way]: starter, ordinary: ending(RAN) }
  const opened = await openLanes(programs, [way], givesWorkers(workers), { kept: NOTHING })
  const pid = opened.start(`/usr/bin/${way}`)
  expect(await opened.ended()).toEqual([pid, exited(RAN)])
  // Once memory is short somewhere, each Worker gives back what it has.
  isWhole(opened)
  return opened
}
/** Starts `/usr/bin/NAME`, and waits until the Worker here has found no memory for what that starts. */
async function startWithout({ host, start }: Lanes, name: string): Promise<number> {
  engine.isFull = true
  const { counters } = host
  const taken = counters.taken + JOBS
  const pid = start(`/usr/bin/${name}`)
  while (counters.taken < taken) await Bun.sleep(1)
  return pid
}
for (const [way, starter, killed] of WAYS) {
  test(
    `${way}: the program runs when there is no memory for a moment only`,
    async () => {
      lanes = await openStarter(way, starter)
      const pid = await startWithout(lanes, way)
      engine.isFull = false
      expect(await lanes.ended()).toEqual([pid, exited(RAN)])
      isWhole(lanes)
    },
    HANG_MS,
  )
  test(
    `${way}: the program is killed when there is none for good`,
    async () => {
      lanes = await openStarter(way, starter)
      const pid = await startWithout(lanes, way)
      expect(await lanes.ended()).toEqual([pid, killed])
      isWhole(lanes)
    },
    HANG_MS,
  )
}
