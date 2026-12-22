// Shared with the stock Node adapter, which loads erasable TypeScript directly.
export const SUBCLOCK_ABSTIME = 1
export const EVENTTYPE_CLOCK = 0

/** `__wasi_subscription_t`: `userdata` at 0, the tag, then a union of clock and fd requests. */
export const SubscriptionRecord = Object.freeze({
  Type: 8,
  Bytes: 48,
} as const)
/** The clock arm of a `__wasi_subscription_t`, as offsets in the whole record. */
export const SubscriptionClock = Object.freeze({
  Id: 16,
  Timeout: 24,
  Flags: 40,
} as const)
/** The fd arm of a `__wasi_subscription_t`, as offsets in the whole record. */
export const SubscriptionFdReadwrite = Object.freeze({
  Fd: 16,
} as const)

/** `__wasi_event_t`: `userdata` at 0, errno, type, then the fd readiness fields. */
export const EventRecord = Object.freeze({
  Error: 8,
  Type: 10,
  Nbytes: 16,
  Flags: 24,
  Bytes: 32,
} as const)
