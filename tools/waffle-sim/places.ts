import { resolve } from "node:path"

/** The address of a program. It is another one in each process. */
const ADDRESS = /blob:[0-9a-f]{8}-/
const CHECKOUT = resolve(import.meta.dir, "..", "..")
/** So much of the text around it is enough to find who wrote it. */
const SHOWN = 200

const placeIn = (text: string): number => {
  const at = text.search(ADDRESS)
  return at < 0 ? text.indexOf(CHECKOUT) : at
}
/** Whether `text` says where something is in this process or on this machine. */
export const namesPlace = (text: string): boolean => placeIn(text) >= 0

/** Something that is another one in the next process got into a run. */
export class PlaceInRunError extends Error {
  override readonly name = "PlaceInRunError"
}
/** For all that a trace or its hash is made of. Without this, two runs of one seed would only give two hashes, and nobody would know why. */
export function assertWithoutPlace(text: string): void {
  const at = placeIn(text)
  if (at < 0) return
  const shown = text.slice(Math.max(0, at - SHOWN), at + SHOWN)
  throw new PlaceInRunError(
    `The run has an address or a path that is not the same everywhere: ${shown}`,
  )
}
