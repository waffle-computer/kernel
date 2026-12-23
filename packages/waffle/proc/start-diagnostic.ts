import { isInstance, rethrowStackExhaustion } from "./intrinsics.ts"
export function errorInstance<T>(
  value: unknown,
  constructor: Parameters<typeof isInstance<T>>[1],
): value is T {
  try {
    return isInstance(value, constructor)
  } catch (error) {
    rethrowStackExhaustion(error)
    return false
  }
}
