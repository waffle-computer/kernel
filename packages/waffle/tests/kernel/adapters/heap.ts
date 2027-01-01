/** For the program `heap-lane`: counts how often its memory really grows, and writes to it through bytes that it keeps. */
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
  // A growth of the memory empties them.
  let kept: GuestMemory["bytes"] | undefined
  const writeSeven = (at: number): void => {
    if (!kept?.length) kept = guest.bytes
    kept[at >>> 0] = 7
  }
  return { imports: { heap: { grown: () => count, write_seven: writeSeven } } }
}
