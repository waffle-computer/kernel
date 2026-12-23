/** What the build with pauses calls. `pauses/` puts these calls into the finished module; a page loads it without them. */

/** Every address is a byte offset into the shared memory. `site` is an index into `out/checked/kernel-sites.json`. */
export interface Sim {
  /** Before a store, an atomic access or a fence, and before a plain load in the build `loads`. */
  pause(site: number, address: number): void
  /** Before a bulk copy. To stop in the middle of it, do a part here and throw. */
  copy(site: number, to: number, from: number, bytes: number): void
  fill(site: number, to: number, value: number, bytes: number): void
  /** Instead of the instruction. How many were woken. A count below 0 is all of them. */
  notify(site: number, address: number, count: number): number
  /** Instead of the instruction. 0 woken, 1 not as expected, 2 timed out. Below 0 there is no time limit. */
  wait(site: number, address: number, expected: number, nanoseconds: bigint): number
  wait64(site: number, address: number, expected: bigint, nanoseconds: bigint): number
}
export interface Site {
  readonly function: string
  readonly index: number
  /** Of the instruction, from the start of the code of the module without pauses. */
  readonly offset: number
  readonly kind: "load" | "store" | "atomic" | "bulk"
  readonly op: string
}

/** The module as it is, with `before` at every pause. */
export function transparent(memory: WebAssembly.Memory, before: () => void): Sim {
  const words = new Int32Array(memory.buffer)
  // The core never waits: what would have to wait goes through TypeScript.
  const never = (): never => {
    throw new Error("the core waits")
  }
  return {
    pause: before,
    copy: before,
    fill: before,
    notify(_site, address, count) {
      before()
      return Atomics.notify(words, address >> 2, count < 0 ? undefined : count)
    },
    wait: never,
    wait64: never,
  }
}
