import type { CallerContext } from "./types.js"

// The dispatcher clones a caller for each request. A file can outlive the request, so
// remove its check at completion and never attach lane references to a driver's caller.
const guards = new WeakMap<CallerContext, () => void>()

export function bindMutationAuthority(caller: CallerContext, authorize: () => void): void {
  guards.set(caller, authorize)
}

export function releaseMutationAuthority(caller: CallerContext): void {
  guards.delete(caller)
}

export function authorizeMutation(caller: CallerContext): void {
  guards.get(caller)?.()
}
