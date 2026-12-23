/** @public Whether this global can construct a runtime right now. */
export const RuntimeAvailabilityState = Object.freeze({
  Free: "free",
  Held: "held",
  Unavailable: "unavailable",
} as const)

interface ObservedOwner {
  /** Only this owner's actual release settles the wait, even after a failed stop. */
  readonly released: (signal?: AbortSignal) => Promise<void>
}

export type RuntimeAvailability =
  | { readonly state: typeof RuntimeAvailabilityState.Free }
  | (ObservedOwner & {
      /** A live runtime, construction or unfinished retirement. */
      readonly state: typeof RuntimeAvailabilityState.Held
      /** Wait for release or a settled failure. Read the page again after waking. */
      readonly changed: (signal: AbortSignal) => Promise<void>
    })
  | (ObservedOwner & {
      /** Retirement failed with no more work pending. Only actual release can supersede it. */
      readonly state: typeof RuntimeAvailabilityState.Unavailable
      readonly error: unknown
    })
