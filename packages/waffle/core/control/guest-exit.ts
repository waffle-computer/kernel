import {
  isInstance,
  Uint8ArrayConstructor,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
  isStackExhaustion,
} from "../../proc/intrinsics/core.js"
import { ExecutionUnwind } from "../unwind.js"

// How a guest leaves its program for good. An import that ends the guest throws an
// `ExecutionUnwind`. A Wasm `catch_all` catches any JavaScript error but never a trap, not even one
// that another module raised. So the import boundary throws a helper module's trap instead and
// remembers what it stands for. Wherever the runtime called into the guest, the trap turns back
// into its reason. See docs/host-abi.md#leaving-a-guest.

/** `(module (func (export "trap") unreachable))` */
const TRAP_MODULE = new Uint8ArrayConstructor([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
  0x01, 0x00, 0x07, 0x08, 0x01, 0x04, 0x74, 0x72, 0x61, 0x70, 0x00, 0x00, 0x0a, 0x05, 0x01, 0x03,
  0x00, 0x00, 0x0b,
])
const RuntimeErrorConstructor = WebAssembly.RuntimeError

/** What each raised trap stands for. Only this module can add one. */
const reasons = new WeakMapConstructor<object, ExecutionUnwind>()
let helperTrap: (() => void) | undefined

/** The realm's helper, made with its first image, before guest code can replace a global. */
function realmTrap(): () => void {
  helperTrap ??= new WebAssembly.Instance(new WebAssembly.Module(TRAP_MODULE)).exports
    .trap as () => void
  return helperTrap
}

/** What `error` stands for: the reason behind a trap raised here, otherwise `error` itself. */
export function exitReason(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return error
  return weakMapGet(reasons, error) ?? error
}

/** Linux's number. The core does not load the process layer's `Signal`. */
const SIGSEGV = 11

/** The guest did something for which Linux ends a program by `signal`. */
export class GuestFault extends ExecutionUnwind {
  constructor(readonly signal: number) {
    super(`guest fault, signal ${signal}`)
  }
}

/**
 * How a guest that `error` ended has ended. The engine's stack error becomes the `SIGSEGV` a
 * program gets on Linux when its stack runs out. `exitReason` leaves that error as it is: where the
 * runtime calls it inside an import, the boundary of that import still ends the guest.
 */
export function guestOutcome(error: unknown): unknown {
  const reason = exitReason(error)
  return isStackExhaustion(reason) ? new GuestFault(SIGSEGV) : reason
}

/** One guest image's way out. Once it leaves, every import it calls leaves again. */
export class GuestExit {
  #reason: ExecutionUnwind | undefined
  readonly #trap: () => void

  constructor(trap = realmTrap()) {
    this.#trap = trap
  }

  /**
   * `fn` as the guest imports it. An import that already has a wrapper calls `enter` and `leave`
   * there instead, which saves every call a second one.
   */
  boundary<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args) => {
      this.enter()
      try {
        return fn(...args)
      } catch (error) {
        throw this.leave(error)
      }
    }
  }

  /** Every import starts here: a guest that left leaves again. */
  enter(): void {
    if (this.#reason !== undefined) throw this.#raise(this.#reason)
  }

  /** Why the guest ended, for what escaped it: its own exit first, whatever it caught before. */
  reason(error: unknown): unknown {
    return this.#reason ?? guestOutcome(error)
  }

  /** What an import throws into the guest for `error`. */
  leave(error: unknown): unknown {
    if (this.#reason !== undefined) return this.#raise(this.#reason)
    const reason = guestOutcome(error)
    if (!isInstance(reason, ExecutionUnwind)) return error
    this.#reason = reason
    return this.#raise(reason)
  }

  /**
   * A trap that stands for `reason`. When the stack has no room for one, the engine's own error
   * leaves from here instead. Nothing may catch that error on its way: Firefox lets a `catch_all`
   * have a stack error that JavaScript caught and threw again.
   */
  #raise(reason: ExecutionUnwind): unknown {
    try {
      this.#trap()
    } catch (error) {
      if (isInstance(error, RuntimeErrorConstructor)) {
        weakMapSet(reasons, error, reason)
        return error
      }
    }
    this.#trap()
    return reason
  }
}
