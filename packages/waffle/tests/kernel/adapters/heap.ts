/** For the program `heap-lane`: counts how often its memory really grows, and writes to it. */
import type { Adapter, GuestMemory } from "../../../adapter.ts"

export default function heap(guest: GuestMemory): Adapter {
  const { prototype } = WebAssembly.Memory
  const { grow } = prototype
  let count = 0
  prototype.grow = function (this: WebAssembly.Memory, pages: number): number {
    const had = grow.call(this, pages)
    count++
    return had
  }
  const writeSeven = (at: number): void => guest.bytes.set([7], at >>> 0)
  return { imports: { heap: { grown: () => count, write_seven: writeSeven } } }
}
