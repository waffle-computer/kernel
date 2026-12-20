/** A byte count sets the exact length. A minimum only grows the file and reports its old length. */
export type ReserveSize = number | { readonly atLeast: number }

/** The measurement succeeded. Only the subsequent extension failed. */
export class ReserveGrowthError extends Error {
  constructor(
    readonly before: number,
    cause: unknown,
  ) {
    super("Could not extend reserve", { cause })
  }
}

/** Measure and, if asked, resize under the same exclusive handle. */
export function sizeReserve(
  before: number,
  size: ReserveSize | undefined,
  resize: (bytes: number) => void,
): number {
  if (size === undefined || size === before) return before
  if (typeof size === "number") {
    resize(size)
    return size
  }
  if (before >= size.atLeast) return before
  try {
    resize(size.atLeast)
    return before
  } catch (error) {
    throw new ReserveGrowthError(before, error)
  }
}
