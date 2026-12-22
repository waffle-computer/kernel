import type { WasmPages } from "./platform.js"

/** Where a charge stands: `AwaitingCollection` and `Debt` are the two states of a stopped holder. */
export const ChargeState = Object.freeze({
  Live: "live",
  Draining: "draining",
  Idle: "idle",
  AwaitingCollection: "awaiting-collection",
  Debt: "debt",
} as const)
export type ChargeState = (typeof ChargeState)[keyof typeof ChargeState]
/** A backing's phase is its holder's charge state; a backing is never idle. */
export type BackingPhase = Exclude<ChargeState, typeof ChargeState.Idle>
/** `retire()` result: still `pending`, or the charge state the stopped backing settled in. */
export type BackingRetirement =
  | "pending"
  | typeof ChargeState.AwaitingCollection
  | typeof ChargeState.Debt

export interface SharedGuestMemoryPlan {
  readonly initialPages: WasmPages
  readonly actualMaximumPages: WasmPages
  readonly sourceMaximumPages: WasmPages
}

export type SharedGuestMemoryShape = SharedGuestMemoryPlan & { readonly kind: "shared-guest" }
export type BackingOwner = Readonly<{ directory: string; pid: number; generation: number }>

export interface SharedGuestSnapshot extends SharedGuestMemoryPlan {
  readonly id: symbol
  readonly owner: BackingOwner
  readonly phase: BackingPhase
  readonly aliases: Readonly<{ reserved: number; transferred: number; retained: number }>
  readonly mappers: Readonly<{ active: number; retained: number }>
  readonly fence: "pending" | "passed" | "failed"
  readonly chargedBytes: number
}

/** Trusted page hooks, bound to the actual Worker before invoking stop. */
export interface SharedGuestStop {
  idle(): void | Promise<void>
  terminate(): unknown
  cleanup(): void | Promise<void>
}

export interface SharedGuestStopReceipt {
  readonly alias: symbol
}

export type SharedGuestFence =
  /**
   * The rollback of a launch no Worker ran: seals admission, then passes once every alias was
   * aborted or stopped without ever leaving the page.
   */
  | Readonly<{ kind: "no-agent" }>
  /**
   * Every alias is an image. Passes once `revoked`, the joined settlement of every image's
   * attachment revocations, has settled, and every alias is stopped or aborted: none is left
   * transferred or retained. The backing never reaches into the attachments itself.
   *
   * Order: before this fence, settle every image. Call `stop()` on a launched image. Call its
   * admission ticket's `abort()` for an image admitted but never launched, and the alias's
   * `abortBeforeTransfer()` for one never admitted (that call throws once a ticket holds the
   * alias). The fence joins the stops but never starts one. Called while any alias has not begun
   * stopping, it throws `SharedGuestFenceOrderError` and leaves the backing as it was, so the
   * caller can stop the rest and fence again.
   */
  | Readonly<{ kind: "images"; revoked: Promise<unknown> }>

/** The images fence was called before every alias began stopping; nothing changed. */
export class SharedGuestFenceOrderError extends Error {
  override readonly name = "SharedGuestFenceOrderError"
}

export interface SharedGuestSafetyReceipt {
  readonly backing: symbol
  readonly kind: "fenced" | "no-agent"
}

export interface SharedGuestSource {
  create(input: SharedGuestMemoryPlan & Readonly<{ owner: BackingOwner }>): SharedGuestBacking
}

export interface SharedGuestMapper {
  readonly id: symbol
  /** Hands the backing's shared memory to a service mapper (e.g. `waffle-fs`), tracking its SAB. */
  transfer(): Readonly<{ memory: WebAssembly.Memory; mapper: symbol }>
  /** Confirms the mapper dropped every reference to the memory and SAB, or proved its Worker exited. */
  detached(): void
  /** Records an unproven mapper detach so the backing stays charged as debt. */
  failed(cause: unknown): void
}

export interface SharedGuestBacking {
  /** Copy the fenced source into an unpublished backing, before the first alias transfers. */
  copyFrom(source: WebAssembly.Memory, guard: import("./declarations.js").InitializerGuard): void
  /** Synchronously inspect copied bytes of a still-hidden backing before the first alias transfers. */
  inspectHidden<T>(visitor: (bytes: Uint8Array) => T): T
  readonly id: symbol
  readonly owner: BackingOwner
  /**
   * Reserves the alias of one Worker that will map the memory, which `worker` names within the
   * process. Every image holds its own filesystem connection and controls.
   */
  alias(worker: number): SharedGuestAlias
  /**
   * Accounts for a non-guest service mapper (such as `waffle-fs`) that borrows the backing's
   * `WebAssembly.Memory`. The backing cannot retire until every attached mapper acknowledges detach.
   */
  mapper(name: string): SharedGuestMapper
  /** Closes admission to new images and mappers: a selected outcome, or an exec sealing its generation. */
  seal(reason?: "exit" | "exec"): void
  fence(input: SharedGuestFence): Promise<SharedGuestSafetyReceipt>
  fail(cause: unknown): void
  retire(): Readonly<{ kind: BackingRetirement }>
}

export interface SharedGuestAlias {
  readonly id: symbol
  transfer(): Readonly<{ memory: WebAssembly.Memory; alias: symbol }>
  /** The memory again, for the next thread of the Worker it was already transferred to. */
  reuse(): WebAssembly.Memory
  abortBeforeTransfer(): void
  stop(lifecycle: SharedGuestStop): Promise<SharedGuestStopReceipt>
  failed(cause: unknown): void
}

export function backingOwner(owner: BackingOwner): BackingOwner {
  if (
    typeof owner.directory !== "string" ||
    !owner.directory ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !Number.isSafeInteger(owner.generation) ||
    owner.generation < 1
  )
    throw new TypeError("Invalid shared guest owner")
  return Object.freeze({
    directory: owner.directory,
    pid: owner.pid,
    generation: owner.generation,
  })
}

export function sameBackingOwner(a: BackingOwner, b: BackingOwner): boolean {
  return a.directory === b.directory && a.pid === b.pid && a.generation === b.generation
}
