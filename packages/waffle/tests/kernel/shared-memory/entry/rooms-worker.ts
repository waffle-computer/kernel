/** One of several threads that take rooms and give them back at the same time. */
import { NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { first, programOn } from "./rooms-fixture.ts"

export interface Order {
  readonly memory: WebAssembly.Memory
  readonly size: Int32Array
  readonly number: number
  readonly rounds: number
}

/** Answers how often somebody else had the same room. */
function shares({ memory, size, number, rounds }: Order): number {
  const { rooms, guest } = programOn(memory, size, new NoteHeader(memory, first))
  let shared = 0
  for (let round = 0; round < rounds; round++) {
    const at = rooms.take()
    const place = at / Int32Array.BYTES_PER_ELEMENT
    const { words } = guest
    if (Atomics.exchange(words, place, number) !== 0) shared++
    for (let i = 1; i < StoreNotes.batch; i++) if (Atomics.load(words, place) !== number) shared++
    Atomics.store(words, place, 0)
    rooms.give(at)
  }
  return shared
}
self.addEventListener("message", ({ data }: MessageEvent<Order>) => postMessage(shares(data)))
