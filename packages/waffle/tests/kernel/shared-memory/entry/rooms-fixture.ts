import { Guest } from "../../../../kernel/abi/guest.ts"
import type { NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import { Rooms } from "../../../../kernel/shared-memory/entry/rooms.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { PAGE_BYTES } from "../../../../memory/wasm-pages.ts"

export const first = PAGE_BYTES + StoreNotes.header

/** Something can happen directly before each atomic step that a thread makes at the words of a room. */
export class SteppedGuest extends Guest {
  beforeStep: () => void = () => {}
  override get words(): Int32Array<ArrayBufferLike> {
    this.beforeStep()
    return super.words
  }
}

/** `size` has how many pages the program has, as the kernel's table. Its memory may have more. */
export function programOn(
  memory: WebAssembly.Memory,
  size: Int32Array,
  header: NoteHeader,
  guest = new Guest(),
): { readonly rooms: Rooms; readonly guest: Guest } {
  guest.bind(memory, { words: size, at: 0 })
  const most = memory.buffer.byteLength / PAGE_BYTES
  const grow = (pages: number): number => {
    const had = Atomics.add(size, 0, pages)
    if (had + pages <= most) return had
    Atomics.sub(size, 0, pages)
    return -1
  }
  return { guest, rooms: new Rooms(guest, header, grow) }
}
