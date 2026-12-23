import { isFailedAllocation, RangeErrorConstructor } from "./intrinsics.ts"
import { errorInstance } from "./start-diagnostic.ts"
export { ExecutableFormatError } from "./start-errno.ts"

/** A failed allocation, or a `RangeError` of our own for one, such as `WafflifyMemoryError`. */
export const outOfMemory = (error: unknown): boolean =>
  isFailedAllocation(error) || errorInstance(error, RangeErrorConstructor)
