import { generateHeapSnapshotForDebugging } from "bun:jsc"
import { collectGarbage } from "./collect-garbage.ts"

declare module "bun:jsc" {
  /** JSC's `GCDebugging` heap snapshot, which records each root's reason; bun-types omits it. */
  function generateHeapSnapshotForDebugging(): GcDebuggingSnapshot
}

/** The heap snapshot format the strides and offsets below describe. */
const SNAPSHOT_VERSION = 3
const SNAPSHOT_TYPE = "GCDebugging"
/** Fields per entry in that format. */
const NODE_FIELDS = 7
const EDGE_FIELDS = 4
const ROOT_FIELDS = 3
/** Offsets inside one entry. */
const NODE_ID = 0
const NODE_BYTES = 1
const NODE_CLASS = 2
const EDGE_FROM = 0
const EDGE_TO = 1
const EDGE_TYPE = 2
const EDGE_DATA = 3
const ROOT_NODE = 0
const ROOT_REASON = 1
/** Edge types whose data indexes `edgeNames`. */
const NAMED_EDGE_TYPES: ReadonlySet<string> = new Set(["Property", "Variable"])
const INDEX_EDGE_TYPE = "Index"
const INTERNAL_EDGE_TYPE = "Internal"
/**
 * A `WeakRef` reports its target as its one internal edge to a cell other than its structure
 * while a `deref()` in the snapshot's job keeps it. That edge is weak; its properties are not.
 */
const WEAK_REF_CLASS = "WeakRef"
const STRUCTURE_CLASS = "Structure"
/** A program that waits in one of its calls. JSC scans its saved stack like the thread's, and the snapshot doesn't say what it found there. */
const SUSPENDED_CLASS = "PinballCompletion"

const BYTES_CLASS = "Uint8Array"
/** What one counts besides its bytes. */
const BYTES_CELL = 48

interface GcDebuggingSnapshot {
  readonly version: number
  readonly type: string
  readonly nodes: readonly number[]
  readonly nodeClassNames: readonly string[]
  readonly edges: readonly number[]
  readonly edgeTypes: readonly string[]
  readonly edgeNames: readonly string[]
  readonly roots: readonly number[]
  readonly labels: readonly string[]
}

interface Step {
  readonly from: number
  readonly name: string
}
/** Who holds whom in one snapshot. */
interface Graph {
  readonly classOf: ReadonlyMap<number, string>
  readonly incoming: ReadonlyMap<number, readonly Step[]>
  /** Why each precise root is one. */
  readonly roots: ReadonlyMap<number, string>
}

/**
 * Finds what keeps one object alive, from a heap snapshot, without holding the object.
 *
 * JSC scans the native stack conservatively, so a stale stack word can keep a dead object alive
 * across many full collections (see `collect-garbage.ts`). The debugging snapshot records only
 * precise roots: strong handles such as timers, wrappers with pending activity such as open
 * ports and `BroadcastChannel` listeners, `Atomics.waitAsync` waiters, compiler plans not yet
 * installed (`JITWorkList`), and protected values such as the global object. Stack words are not
 * among them, neither the thread's nor those of a suspended program.
 */
export class RetentionProbe {
  /** A property key no other object carries: the snapshot edge it names finds the target. */
  private readonly key = `retentionProbe-${crypto.randomUUID()}`
  private readonly target: WeakRef<object>

  constructor(target: object) {
    this.target = new WeakRef(target)
    Object.defineProperty(target, this.key, { value: {} })
  }

  /** Whether the target was collected. */
  collected(): boolean {
    return this.target.deref() === undefined
  }

  /**
   * What holds the target, as text: a shortest path from a precise root to it, or one to a program
   * that is suspended, whose stack may hold it. `undefined` when this snapshot has neither. Then
   * the target was collected, or only a word on this thread's own stack points to it. That is no
   * leak: the snapshot runs in a task of its own, so no call that made the target is still there.
   * Throws on a snapshot format it cannot read.
   *
   * The caller is suspended in this call. The pending call sits on the global object meanwhile, so
   * everything the caller still holds, its locals and temporaries included, counts as precisely
   * held rather than as stack words.
   */
  async holder(): Promise<string | undefined> {
    const holder = globalThis as Record<string, unknown>
    const heldKey = `${this.key}-caller`
    const pending = Promise.withResolvers<GcDebuggingSnapshot>()
    holder[heldKey] = pending.resolve
    setTimeout(() => {
      try {
        pending.resolve(checkedSnapshot(generateHeapSnapshotForDebugging()))
      } catch (error) {
        pending.reject(error)
      } finally {
        Reflect.deleteProperty(holder, heldKey)
      }
    })
    const snapshot = await pending.promise
    const target = namedEdgeSource(snapshot, this.key)
    if (target === undefined) return undefined
    const graph = graphOf(snapshot)
    return describePath(graph, target) ?? describeSuspended(graph)
  }
}

/**
 * What still holds one of these objects, which nobody should hold any more, or `undefined`.
 *
 * That an object stays through every collection is no proof that somebody holds it: a word on this
 * thread's stack can do that too, for as long as its frame lasts. So for those that stay a
 * snapshot decides.
 */
export async function holderAmong(
  probes: readonly RetentionProbe[],
  limitMs?: number,
): Promise<string | undefined> {
  if (await collectGarbage(() => probes.every((probe) => probe.collected()), limitMs))
    return undefined
  for (const probe of probes) {
    const holder = await probe.holder()
    if (holder !== undefined) return holder
  }
  return undefined
}

/**
 * How many `Uint8Array`s of this length there are after a collection, whoever holds them. With a length that nothing else in the
 * process uses, that counts the arrays of one test, and their copies too, which it has no reference to. One whose `buffer` was
 * asked for, or that has a `subarray`, no longer says its length and is left out.
 */
export function arraysOf(length: number): number {
  const { nodes, nodeClassNames } = checkedSnapshot(generateHeapSnapshotForDebugging())
  let count = 0
  for (let i = 0; i < nodes.length; i += NODE_FIELDS) {
    if (nodes[i + NODE_BYTES] !== BYTES_CELL + length) continue
    if (nodeClassNames[nodes[i + NODE_CLASS]!] === BYTES_CLASS) count++
  }
  return count
}

/** `snapshot`, refused unless its format is the one this parser reads. */
function checkedSnapshot(snapshot: GcDebuggingSnapshot): GcDebuggingSnapshot {
  const shaped =
    snapshot.nodes.length % NODE_FIELDS === 0 &&
    snapshot.edges.length % EDGE_FIELDS === 0 &&
    snapshot.roots.length % ROOT_FIELDS === 0
  if (snapshot.version === SNAPSHOT_VERSION && snapshot.type === SNAPSHOT_TYPE && shaped) {
    return snapshot
  }
  const shape = shaped ? "" : " with tables of another shape"
  throw new Error(
    `RetentionProbe reads ${SNAPSHOT_TYPE} heap snapshot version ${SNAPSHOT_VERSION}, but this ` +
      `Bun produced ${snapshot.type} version ${snapshot.version}${shape}; update the format ` +
      "constants in tests/precise-retainers.ts.",
  )
}

/** The object holding the one property edge named `name`. */
function namedEdgeSource(snapshot: GcDebuggingSnapshot, name: string): number | undefined {
  const nameIndex = snapshot.edgeNames.indexOf(name)
  if (nameIndex === -1) return undefined
  for (let i = 0; i < snapshot.edges.length; i += EDGE_FIELDS) {
    const type = snapshot.edgeTypes[snapshot.edges[i + EDGE_TYPE]!]!
    if (NAMED_EDGE_TYPES.has(type) && snapshot.edges[i + EDGE_DATA] === nameIndex) {
      return snapshot.edges[i + EDGE_FROM]
    }
  }
  return undefined
}

function graphOf(snapshot: GcDebuggingSnapshot): Graph {
  const classOf = nodeClasses(snapshot)
  return { classOf, incoming: incomingEdges(snapshot, classOf), roots: rootReasons(snapshot) }
}

function nodeClasses(snapshot: GcDebuggingSnapshot): Map<number, string> {
  const classOf = new Map<number, string>()
  for (let i = 0; i < snapshot.nodes.length; i += NODE_FIELDS) {
    const className = snapshot.nodeClassNames[snapshot.nodes[i + NODE_CLASS]!]!
    classOf.set(snapshot.nodes[i + NODE_ID]!, className)
  }
  return classOf
}

function edgeName(snapshot: GcDebuggingSnapshot, index: number): string {
  const type = snapshot.edgeTypes[snapshot.edges[index + EDGE_TYPE]!]!
  const data = snapshot.edges[index + EDGE_DATA]!
  if (NAMED_EDGE_TYPES.has(type)) return snapshot.edgeNames[data]!
  return type === INDEX_EDGE_TYPE ? `[${data}]` : type
}

function isWeakTarget(
  snapshot: GcDebuggingSnapshot,
  classOf: ReadonlyMap<number, string>,
  index: number,
): boolean {
  if (classOf.get(snapshot.edges[index + EDGE_FROM]!) !== WEAK_REF_CLASS) return false
  if (snapshot.edgeTypes[snapshot.edges[index + EDGE_TYPE]!] !== INTERNAL_EDGE_TYPE) return false
  return classOf.get(snapshot.edges[index + EDGE_TO]!) !== STRUCTURE_CLASS
}

/** Every retainer of each node, except a `WeakRef`'s weak target edge. */
function incomingEdges(
  snapshot: GcDebuggingSnapshot,
  classOf: ReadonlyMap<number, string>,
): Map<number, Step[]> {
  const incoming = new Map<number, Step[]>()
  for (let i = 0; i < snapshot.edges.length; i += EDGE_FIELDS) {
    if (isWeakTarget(snapshot, classOf, i)) continue
    const from = snapshot.edges[i + EDGE_FROM]!
    const to = snapshot.edges[i + EDGE_TO]!
    const steps = incoming.get(to) ?? []
    steps.push({ from, name: edgeName(snapshot, i) })
    incoming.set(to, steps)
  }
  return incoming
}

function rootReasons(snapshot: GcDebuggingSnapshot): Map<number, string> {
  const reasons = new Map<number, string>()
  for (let i = 0; i < snapshot.roots.length; i += ROOT_FIELDS) {
    const reason = snapshot.labels[snapshot.roots[i + ROOT_REASON]!]!
    reasons.set(snapshot.roots[i + ROOT_NODE]!, reason)
  }
  return reasons
}

/** A path to a program that is suspended and that something holds. Its stack may hold more. */
function describeSuspended(graph: Graph): string | undefined {
  for (const [id, className] of graph.classOf) {
    if (className !== SUSPENDED_CLASS) continue
    const path = describePath(graph, id, "a suspended program, whose stack may hold it")
    if (path !== undefined) return path
  }
  return undefined
}

/** Walk retainers back from `target` to the nearest precise root, breadth first. */
function describePath(graph: Graph, target: number, name = "target"): string | undefined {
  const { incoming, roots } = graph
  const toward = new Map<number, Step | undefined>([[target, undefined]])
  const queue = [target]
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!
    if (roots.has(id)) return formatPath(graph, toward, id, name)
    for (const step of incoming.get(id) ?? []) {
      if (toward.has(step.from)) continue
      toward.set(step.from, { from: id, name: step.name })
      queue.push(step.from)
    }
  }
  return undefined
}

function formatPath(
  { classOf, roots }: Graph,
  toward: ReadonlyMap<number, Step | undefined>,
  root: number,
  name: string,
): string {
  const parts = [`root (${roots.get(root)})`]
  for (let id = root, step = toward.get(id); step; id = step.from, step = toward.get(id)) {
    parts.push(`${classOf.get(id)} -${step.name}->`)
  }
  return parts.concat(name).join(" ")
}
