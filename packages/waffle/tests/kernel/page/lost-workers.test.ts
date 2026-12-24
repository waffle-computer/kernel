/** A Worker that the browser has ended without a word. The tables are real, and the Workers and the browser's locks are played. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { HOME, Kernel, LANES, P, ProcState } from "../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

const SECOND = 1
/** So long nothing happens by itself. */
const QUIET_MS = 20
const READY = { data: { ready: true } }

let restore = (): void => {}
let system: System
let workers: PlayedWorker[]
let failures: string[]
beforeEach(() => {
  restore = playNoPrograms()
  workers = []
  failures = []
})
afterEach(async () => {
  await system.stop()
  restore()
})
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** The Worker that the page starts as number `count` can take programs. */
async function ready(count: number): Promise<void> {
  await until(() => workers.length >= count)
  workers[count - 1]!.onmessage!(READY)
}
/** With two Workers for programs. */
async function boot({ locks = new PlayedLocks(), ...options }: SystemOptions = {}): Promise<void> {
  const program = (): Worker => {
    const worker = new PlayedWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  const booting = System.boot({
    warm: 2,
    workers: 2,
    locks,
    sources: { program, lanes: program },
    onError: (error) => failures.push(String(error)),
    ...options,
  })
  const count = options.host?.lanes ? 3 : 2
  for (let worker = 1; worker <= count; worker++) await ready(worker)
  system = await booting
}
const numbers = (): number[] => Array.from(system.remotes.keys()).toSorted((a, b) => a - b)
const lost = (number: number): string =>
  `Error: Worker ${number} has ended by itself, and its programs with it`
/** What a call to the first Worker comes to. */
const answered = (): Promise<string> =>
  system.call("describe", []).then(
    () => "an answer",
    (error: Error) => error.message,
  )

test("a call to the first Worker fails when the browser ends it, and the next one reaches another Worker", async () => {
  await boot()
  const call = answered()
  workers[HOME]!.vanish()
  expect(await call).toBe("Worker 0 was ended")
  expect(await answered()).toBe("there is no Worker 0 now")
  await ready(3)
  await until(() => system.remotes.get(HOME)?.works === true)
  const next = answered()
  workers[2]!.onmessage!({ data: { id: 1, value: "" } })
  expect(await next).toBe("an answer")
  expect({ failures, numbers: numbers() }).toEqual({
    failures: [lost(HOME)],
    numbers: [HOME, SECOND],
  })
})
test("a Worker that ends with the kernel's lock in its hand gives it back, and its programs end", async () => {
  await boot()
  const inside = new Kernel(system.memory, system.at, SECOND)
  inside.begin()
  const slot = inside.createHost(SECOND)
  inside.lock()
  workers[SECOND]!.vanish()
  await until(() => !system.remotes.has(SECOND) && system.kernel.mutex.holder === 0)
  expect(system.kernel.proc(slot, P.State)).not.toBe(ProcState.Running)
  expect(await system.audit()).toEqual([])
  expect(failures).toEqual([lost(SECOND)])
})
test("the Worker that answers lanes is started again when the browser ends it", async () => {
  await boot({ host: { lanes: ["none"] } })
  // It comes after the first one for programs.
  workers[1]!.vanish()
  await ready(4)
  await until(() => system.remotes.get(LANES)?.works === true)
  expect({ failures, numbers: numbers() }).toEqual({
    failures: [lost(LANES)],
    numbers: [HOME, SECOND, LANES],
  })
})
test("a Worker that the page ends is not reported, nor are those of a system that ends", async () => {
  await boot()
  await system.kill(SECOND)
  await system.stop()
  await Bun.sleep(QUIET_MS)
  expect(failures).toEqual([])
  expect(workers).toHaveLength(2)
})
test("a Worker that ends in the moment in which its system ends is not replaced", async () => {
  await boot()
  workers[SECOND]!.vanish()
  const stopping = system.stop()
  workers[HOME]!.vanish()
  await stopping
  await Bun.sleep(QUIET_MS)
  expect(failures).toEqual([])
  expect(workers).toHaveLength(2)
})
test("a browser that ends the page's wait for a lock says nothing about the Worker", async () => {
  const all = new PlayedLocks()
  const ends: (() => void)[] = []
  const asked = new Set<string>()
  // As WebKit does when it suspends the page.
  const locks: Locks = {
    request: (name, options, use) => {
      asked.add(name)
      const suspended = Promise.withResolvers<never>()
      ends.push(() => suspended.reject(new DOMException("suspended", "AbortError")))
      return Promise.race([all.request(name, options, use), suspended.promise])
    },
  }
  await boot({ locks })
  asked.clear()
  for (const end of ends.splice(0)) end()
  await until(() => numbers().every((number) => asked.has(system.remotes.get(number)!.lockName)))
  expect({ failures, numbers: numbers() }).toEqual({ failures: [], numbers: [HOME, SECOND] })
  workers[SECOND]!.vanish()
  await until(() => failures.length > 0)
  expect(failures).toEqual([lost(SECOND)])
})
test("an error in a Worker that goes on is reported", async () => {
  await boot()
  workers[SECOND]!.onerror!({ message: "RangeError: boom" })
  expect(failures).toHaveLength(1)
  expect(failures[0]).toContain("RangeError: boom")
  expect(numbers()).toEqual([HOME, SECOND])
})
