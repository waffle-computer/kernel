/// <reference lib="webworker" />
/** One Worker of a scene: the one that changes, or one that looks. Runs in browsers and in Bun. */
import { chooseCore, fromServer, memories } from "../../../core-rust/version.ts"
import { makeWorld, newWorker, stopClock, type World } from "../world.ts"
import { Task } from "../../task.ts"
import { Hand, SCENES, type Scene, TORN } from "./scenes.ts"

/** What the changing Worker made, for those that look. */
export interface Stage {
  readonly memory: SharedArrayBuffer
  /** The same for a core in Wasm. */
  readonly tables: WebAssembly.Memory | undefined
  readonly at: World["at"]
  readonly slot: number
  readonly pid: number
  /** The number of the last change, doubled, and one more while the next one runs. */
  readonly turn: SharedArrayBuffer
}
export const Role = { CHANGE: "change", LOOK: "look" } as const
export type Order =
  | { readonly role: typeof Role.CHANGE; readonly scene: string; readonly ms: number; readonly core: string | undefined }
  | { readonly role: typeof Role.LOOK; readonly scene: string; readonly number: number; readonly stage: Stage; readonly core: string | undefined }
export interface Seen {
  looks: number
  /** Answers that had to be one certain state, because nothing changed meanwhile. */
  still: number
  torn: number
  stale: number
  /** The first few that were wrong. */
  readonly bad: string[]
}
export type Report = { readonly stage: Stage } | { readonly changes: number } | { readonly seen: Seen } | { readonly error: string }

const OVER = -1
const SOME = 5
const FIRST_NUMBER = 2
/** Up to so many empty steps between two changes, so that there is time to look at a state. */
const LONGEST_REST = 400
/** The clock and the message queue are not looked at more often than this. */
const BETWEEN_LOOKS_AT_CLOCK = 256

const say = (report: Report): void => postMessage(report)
let sink = 0
function rest(): void {
  for (let left = Math.random() * LONGEST_REST; left > 0; left--) sink ^= left
}

function change(scene: Scene, ms: number): void {
  stopClock()
  const now = performance.now.bind(performance)
  const world = makeWorld()
  const hand = new Hand(world)
  // The mode says the state, so all of its bits have to get through.
  world.calls.umask(world.tasks[0]!, 0)
  scene.prepare(hand)
  const turn = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const word = new Int32Array(turn)
  const [task] = world.tasks
  // The descriptor that `times` uses.
  hand.open("/open/it", 0, 0)
  const { memory } = world.kernel
  say({ stage: { memory, tables: memories.get(memory), at: world.at, slot: task!.slot, pid: task!.pid, turn } })
  const end = now() + ms
  let number = 1
  for (; number % BETWEEN_LOOKS_AT_CLOCK !== 0 || now() < end; number++) {
    Atomics.store(word, 0, number * 2 - 1)
    scene.change(hand, number)
    Atomics.store(word, 0, number * 2)
    rest()
  }
  Atomics.store(word, 0, OVER)
  say({ changes: number })
}

function look(scene: Scene, number: number, { memory, tables, at, slot, pid, turn }: Stage): void {
  if (tables) memories.set(memory, tables)
  const hand = new Hand(newWorker(memory, at, number, [new Task(slot, pid)]))
  const word = new Int32Array(turn)
  const seen: Seen = { looks: 0, still: 0, torn: 0, stale: 0, bad: [] }
  for (;;) {
    const before = Atomics.load(word, 0)
    if (before === OVER) break
    const got = scene.look(hand)
    const after = Atomics.load(word, 0)
    seen.looks++
    const isStill = before === after && before % 2 === 0
    if (isStill) seen.still++
    const want = isStill ? scene.after(before / 2) : got
    if (got !== TORN && got === want) continue
    if (got === TORN) seen.torn++
    else seen.stale++
    if (seen.bad.length < SOME) seen.bad.push(`${got} between ${before} and ${after}, not ${want}`)
  }
  say({ seen })
}

/** In Bun the modules come from the disk. */
const bytesOf = async (path: string): Promise<BufferSource> => ("Bun" in globalThis ? (await import("../../../../packages/waffle/tests/kernel/built-core.ts")).coreFile(path) : fromServer(path))
async function take(data: Order): Promise<void> {
  const scene = SCENES[data.scene]!
  try {
    await chooseCore(data.core, bytesOf)
    if (data.role === Role.CHANGE) change(scene, data.ms)
    else look(scene, data.number + FIRST_NUMBER, data.stage)
  } catch (error) {
    say({ error: String((error as Error).stack ?? error) })
  }
}
addEventListener("message", ({ data }: MessageEvent<Order>) => void take(data))
