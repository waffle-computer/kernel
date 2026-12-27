/** A port as the clone sees it. Only `ports.ts` implements it. */
export abstract class TransferablePort extends EventTarget {
  /** Whether this object still holds its end of the channel. */
  abstract readonly attached: boolean
  /** A detached port that can take this one's place in a message. */
  abstract successor(): TransferablePort
  /** Give this end of the channel to `successor`. */
  abstract moveTo(successor: TransferablePort): void
}

export interface ClonedMessage {
  readonly value: unknown
  /** The ports that moved, in the order the sender listed them. */
  readonly ports: readonly TransferablePort[]
}

function cloneError(message: string): DOMException {
  return new DOMException(message, "DataCloneError")
}

/** Check the whole list before anything moves, so a refused send leaves the sender's objects alone. */
function checkTransfer(transfer: readonly unknown[], source: TransferablePort | undefined): void {
  if (new Set(transfer).size !== transfer.length) throw cloneError("An object is listed twice")
  for (const item of transfer) {
    if (item === source) throw cloneError("A port cannot carry itself")
    if (item instanceof TransferablePort) {
      if (!item.attached) throw cloneError("The port was already transferred")
      continue
    }
    if (!(item instanceof ArrayBuffer)) throw cloneError("The object cannot be transferred")
    if (item.detached) throw cloneError("The ArrayBuffer is detached")
  }
}

/** The engine's own error has a stack with paths of this machine, unlike all others of the simulated browser. */
function cloneLeaf(value: object): object {
  try {
    return structuredClone(value)
  } catch {
    throw cloneError("The object cannot be cloned")
  }
}

type ViewConstructor = new (buffer: ArrayBufferLike, offset: number, length?: number) => object

/**
 * Structured clone for modeled sends. The engine's own clone copies the leaves. It cannot carry a
 * simulated port, and it wraps shared memory in a new object, which would hide that two actors wait
 * on the same bytes. So this walks the containers, and keeps shared buffers as they are.
 */
class Cloner {
  private readonly copies = new Map<object, object>()

  /** Use `copy` wherever the message names `original`. */
  replace(original: object, copy: object): void {
    this.copies.set(original, copy)
  }

  clone(value: unknown): unknown {
    if (typeof value !== "object" || value === null) return this.clonePrimitive(value)
    return this.copies.get(value) ?? this.cloneObject(value)
  }

  private clonePrimitive(value: unknown): unknown {
    if (typeof value === "function" || typeof value === "symbol") {
      throw cloneError(`A ${typeof value} cannot be cloned`)
    }
    return value
  }

  private remember<T extends object>(original: object, copy: T): T {
    this.copies.set(original, copy)
    return copy
  }

  private cloneObject(value: object): object {
    if (value instanceof SharedArrayBuffer) return value
    if (ArrayBuffer.isView(value)) return this.cloneView(value)
    if (Array.isArray(value)) return this.cloneArray(value)
    if (value instanceof Map) return this.cloneMap(value)
    if (value instanceof Set) return this.cloneSet(value)
    if (value instanceof TransferablePort) throw cloneError("A port must be in the transfer list")
    if (this.isLeaf(value)) return this.remember(value, cloneLeaf(value))
    return this.cloneFields(value)
  }

  /** Objects with internal state the engine clones, or refuses, by itself. */
  private isLeaf(value: object): boolean {
    return Object.prototype.toString.call(value) !== "[object Object]"
  }

  private cloneView(view: ArrayBufferView): object {
    const buffer = this.clone(view.buffer) as ArrayBufferLike
    const View = view.constructor as ViewConstructor
    const length = view instanceof DataView ? view.byteLength : (view as Uint8Array).length
    return this.remember(view, new View(buffer, view.byteOffset, length))
  }

  private cloneArray(items: readonly unknown[]): unknown[] {
    const copy = this.remember(items, [] as unknown[])
    for (const item of items) copy.push(this.clone(item))
    return copy
  }

  private cloneMap(entries: ReadonlyMap<unknown, unknown>): Map<unknown, unknown> {
    const copy = this.remember(entries, new Map<unknown, unknown>())
    for (const [key, value] of entries) copy.set(this.clone(key), this.clone(value))
    return copy
  }

  private cloneSet(items: ReadonlySet<unknown>): Set<unknown> {
    const copy = this.remember(items, new Set<unknown>())
    for (const item of items) copy.add(this.clone(item))
    return copy
  }

  private cloneFields(value: object): object {
    const copy = this.remember(value, {} as Record<string, unknown>)
    for (const [key, field] of Object.entries(value)) copy[key] = this.clone(field)
    return copy
  }
}

/** Clone `value` as a send does: everything in `transfer` moves, or nothing does. */
export function cloneMessage(
  value: unknown,
  transfer: readonly unknown[] = [],
  source?: TransferablePort,
): ClonedMessage {
  checkTransfer(transfer, source)
  const cloner = new Cloner()
  const moves = transfer
    .filter((item) => item instanceof TransferablePort)
    .map((port) => ({ port, successor: port.successor() }))
  for (const { port, successor } of moves) cloner.replace(port, successor)
  const cloned = cloner.clone(value)
  detachAll(transfer.filter((item) => item instanceof ArrayBuffer))
  // Nothing can fail from here on.
  for (const { port, successor } of moves) port.moveTo(successor)
  return { value: cloned, ports: moves.map(({ successor }) => successor) }
}

/**
 * Take the sender's bytes away, since the message holds a copy. The engine checks the whole list
 * before it detaches any, and refuses the memory of a WebAssembly instance.
 */
function detachAll(buffers: readonly ArrayBuffer[]): void {
  if (buffers.length === 0) return
  try {
    structuredClone(undefined, { transfer: buffers.slice() })
  } catch {
    throw cloneError("An ArrayBuffer cannot be detached")
  }
}
