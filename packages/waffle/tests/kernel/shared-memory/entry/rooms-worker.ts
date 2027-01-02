/** One of several threads that take rooms and give them back at the same time. */
import { NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import { first, programOn } from "./rooms-fixture.ts"

export interface Order {
  readonly memory: WebAssembly.Memory
  readonly size: Int32Array
  /** How many of the threads are here. They begin together, or the first would be through before the last one comes. */
  readonly arrived: Int32Array
  readonly threads: number
  readonly number: number
  readonly rounds: number
}
/** Long enough that somebody else with the same room comes by, and short enough that they meet often. */
const LOOKS = 64

/** Answers how often somebody else had the same room. */
function shares({ memory, size, arrived, threads, number, rounds }: Order): number {
  const { rooms, guest } = programOn(memory, size, new NoteHeader(memory, first))
  let shared = 0
  Atomics.add(arrived, 0, 1)
  while (Atomics.load(arrived, 0) < threads);
  for (let round = 0; round < rounds; round++) {
    const at = rooms.take()
    const place = at / Int32Array.BYTES_PER_ELEMENT
    const { words } = guest
    if (Atomics.exchange(words, place, number) !== 0) shared++
    for (let i = 0; i < LOOKS; i++) if (Atomics.load(words, place) !== number) shared++
    Atomics.store(words, place, 0)
    rooms.give(at)
  }
  return shared
}
self.addEventListener("message", ({ data }: MessageEvent<Order>) => postMessage(shares(data)))
