/** A `vfork` parent that goes on before its child has left the memory that they share. */
import { type Image, PAGE, pagesOf, type Snapshot, wholeFrom } from "../program.ts"

/**
 * The parent as it would go on in a memory of its own, while its child still runs in the one that they share. Undefined when the
 * engine has no room for that. The child notices nothing: its stack stays as it is.
 */
export function wholeBeside(image: Image, parent: Snapshot): Snapshot | undefined {
  const { from } = parent.ranges[0]!
  const pages = pagesOf(image)
  const end = pages * PAGE
  const bytes = copyOf(image.place.guest.all, from, end)
  return bytes && wholeFrom({ ...parent, bytes, ranges: [{ from, end }], pages }, parent)
}

function copyOf(memory: Uint8Array, from: number, end: number): Uint8Array | undefined {
  try {
    return memory.slice(from, end)
  } catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
}
