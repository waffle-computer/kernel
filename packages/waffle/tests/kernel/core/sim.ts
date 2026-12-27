/** What the build with pauses calls. `pauses/` puts these calls into the finished module; a page loads it without them. */

/** Every address is a byte offset into the shared memory. `site` is an index into `out/checked/kernel-sites.json`. */
export interface Sim {
  /** Before a store, an atomic access or a fence, and before a plain load in the build `loads`. */
  pause(site: number, address: number): void
  /** Instead of the instruction, as all that follow. To stop in the middle of it, do a part and throw. */
  copy(site: number, to: number, from: number, bytes: number): void
  fill(site: number, to: number, value: number, bytes: number): void
  /** How many were woken. A count below 0 is all of them. */
  notify(site: number, address: number, count: number): number
  /** 0 woken, 1 not as expected, 2 timed out. Below 0 there is no time limit. */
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

/** What `memory.copy` does. It isn't `set`, because a test replaces that to count the copies that JavaScript makes for a call. */
export function move(
  bytes: Uint8Array,
  to: number,
  from: number,
  length: number,
  midway?: () => void,
): void {
  // The instruction takes them without a sign, and an import gets them with one.
  const [target, source, count] = [to >>> 0, from >>> 0, length >>> 0]
  if (Math.max(target, source) + count > bytes.length)
    throw new RangeError("a copy goes past the end of the memory")
  if (!midway) {
    bytes.copyWithin(target, source, source + count)
    return
  }

  // Copy the tail first when the head would overwrite part of its source.
  const half = count >>> 1
  const head = (): void => void bytes.copyWithin(target, source, source + half)
  const tail = (): void => void bytes.copyWithin(target + half, source + half, source + count)
  const backwards = target > source && target < source + count
  const [first, last] = backwards ? [tail, head] : [head, tail]
  first()
  midway()
  last()
}
/** The module as it is, with `before` at every pause. */
export function transparent(memory: WebAssembly.Memory, before: () => void): Sim {
  const { buffer } = memory
  const [words, all] = [new Int32Array(buffer), new Uint8Array(buffer)]
  // The core never waits: what would have to wait goes through TypeScript.
  const never = (): never => {
    throw new Error("the core waits")
  }
  return {
    pause: before,
    copy(_site, to, from, bytes) {
      before()
      move(all, to, from, bytes)
    },
    fill(_site, to, value, bytes) {
      before()
      new Uint8Array(buffer, to >>> 0, bytes >>> 0).fill(value)
    },
    notify(_site, address, count) {
      before()
      return Atomics.notify(words, address >> 2, count < 0 ? undefined : count)
    },
    wait: never,
    wait64: never,
  }
}

/** Also pause halfway through a copy or fill. */
export function stoppable(
  tables: WebAssembly.Memory,
  step: () => void,
  // `look` records copies and fills. The caller reports other accesses in its own `pause`.
  look?: (site: number, address: number) => void,
): Sim {
  const bytes = new Uint8Array(tables.buffer)
  /** A Worker may also end when a part of the bytes is there. */
  const copy = (site: number, to: number, from: number, length: number): void => {
    look?.(site, to)
    step()
    move(bytes, to, from, length, step)
  }
  const fill = (site: number, to: number, value: number, length: number): void => {
    look?.(site, to)
    step()
    const half = length >>> 1
    const target = new Uint8Array(tables.buffer, to >>> 0, length >>> 0)
    target.fill(value, 0, half)
    step()
    target.fill(value, half)
  }
  return { ...transparent(tables, step), copy, fill }
}
