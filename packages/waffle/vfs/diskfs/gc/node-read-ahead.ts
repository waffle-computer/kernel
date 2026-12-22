import type { PhysicalRef } from "../format.js"

/**
 * The most nodes one read asks the disk for: 128 KiB. Requests from other work wait behind one
 * read at the most, and the walk gives its Worker back after checking this many nodes.
 */
export const MAX_NODES_PER_READ = 32
/**
 * The most nodes a walk holds that it has read and not yet checked: 256 KiB, a full read at each of
 * two levels. Below more wide levels than that, reads get smaller, down to one node, instead.
 */
export const MAX_NODES_HELD = 64

/** A node the walk has still to visit. */
export interface QueuedNode {
  readonly ref: PhysicalRef
  readonly depth: number
}

/**
 * Reads the nodes of a depth-first walk together with the siblings it visits next, so that a disk
 * behind a Worker costs one message for many nodes. It holds raw pages: the walk checks each one
 * when it gets there, in the same order as if it had read them one by one.
 */
export class NodeReadAhead {
  private readonly held = new Map<bigint, Uint8Array>()

  constructor(
    private readonly read: (refs: readonly PhysicalRef[]) => Promise<readonly Uint8Array[]>,
    private readonly visited: ReadonlySet<bigint> | undefined,
  ) {}

  /** The page of `node`. `queue` ends with what the walk visits next. */
  async take(node: QueuedNode, queue: readonly QueuedNode[]): Promise<Uint8Array> {
    const early = this.held.get(node.ref.pbn)
    if (early) {
      this.held.delete(node.ref.pbn)
      return early
    }
    const refs = this.withNextSiblings(node, queue)
    const pages = await this.read(refs)
    for (let i = 1; i < refs.length; i++) this.held.set(refs[i]!.pbn, pages[i]!)
    return pages[0]!
  }

  /** The walk passes over a node that it may have read already. */
  forget(pbn: bigint): void {
    this.held.delete(pbn)
  }

  private withNextSiblings(node: QueuedNode, queue: readonly QueuedNode[]): PhysicalRef[] {
    const refs = [node.ref]
    const room = Math.min(MAX_NODES_PER_READ, MAX_NODES_HELD - this.held.size)
    for (let i = queue.length - 1; i >= 0 && refs.length < room; i--) {
      const next = queue[i]!
      // Below its siblings the queue holds those of its parent.
      if (next.depth !== node.depth) break
      if (!this.visited?.has(next.ref.pbn)) refs.push(next.ref)
    }
    return refs
  }
}
