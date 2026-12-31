import { generateHeapSnapshotForDebugging } from "bun:jsc"
import { collectGarbage } from "./collect-garbage.ts"
import { weakMapEntries } from "./weak-map-entries.ts"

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
const NODE_ADDRESS = 5
const EDGE_FROM = 0
const EDGE_TO = 1
const EDGE_TYPE = 2
const EDGE_DATA = 3
const ROOT_NODE = 0
const ROOT_REASON = 1
const ROOT_ACTIVITY = 2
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
const WEAK_MAP_CLASS = "WeakMap"
/**
 * With these reasons JSC marks what follows from something that is alive already: the value of a `WeakMap` whose key is alive,
 * optimized code once everything it refers to weakly is alive, and what listens to an object that is alive. So they never say
 * that somebody holds the object.
 */
const FOLLOWS_REASONS: ReadonlySet<string> = new Set(["Output", "DOMGCOutput"])
/** A program that waits in one of its calls. JSC scans its saved stack like the thread's, and the snapshot doesn't say what it found there. */
const SUSPENDED_CLASS = "PinballCompletion"

const BYTES_CLASS = "Uint8Array"
/** What one counts besides its bytes. */
const BYTES_CELL = 48

interface GcDebuggingSnapshot {
  readonly version: number
  readonly type: string
  /** All are numbers but the addresses, such as `"0x7f0123456780"`. */
  readonly nodes: readonly (number | string)[]
  readonly nodeClassNames: readonly string[]
  readonly edges: readonly number[]
  readonly edgeTypes: readonly string[]
  readonly edgeNames: readonly string[]
  readonly roots: readonly number[]
  readonly labels: readonly string[]
}

interface Step {
  readonly to: number
  readonly name: string
}
/** From where a node was reached first. */
interface Origin {
  readonly from: number
  readonly name: string
}
/** Who holds whom in one snapshot. */
interface Graph {
  readonly classOf: ReadonlyMap<number, string>
  readonly outgoing: ReadonlyMap<number, readonly Step[]>
  /** Why each precise root is one. */
  readonly roots: ReadonlyMap<number, string>
  readonly addressOf: ReadonlyMap<number, number>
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
 *
 * What only follows from another object is no root here, whatever the snapshot says (`FOLLOWS_REASONS`).
 * The value of a `WeakMap` counts as held when both the map and its key are.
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
    const pending = Promise.withResolvers<string | undefined>()
    holder[heldKey] = pending.resolve
    setTimeout(() => {
      try {
        // This looks into the engine's memory too, so nothing else may run between.
        pending.resolve(this.describeHolder(generateHeapSnapshotForDebugging()))
      } catch (error) {
        pending.reject(error)
      } finally {
        Reflect.deleteProperty(holder, heldKey)
      }
    })
    return await pending.promise
  }

  private describeHolder(snapshot: GcDebuggingSnapshot): string | undefined {
    checkSnapshot(snapshot)
    const target = namedEdgeSource(snapshot, this.key)
    if (target === undefined) return undefined
    const graph = graphOf(snapshot)
    const reached = reachedFrom(graph)
    return describePath(graph, reached, target) ?? describeSuspended(graph, reached)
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
  const snapshot = generateHeapSnapshotForDebugging()
  checkSnapshot(snapshot)
  const { nodes, nodeClassNames } = snapshot
  let count = 0
  for (let i = 0; i < nodes.length; i += NODE_FIELDS) {
    if (nodes[i + NODE_BYTES] !== BYTES_CELL + length) continue
    if (nodeClassNames[Number(nodes[i + NODE_CLASS])] === BYTES_CLASS) count++
  }
  return count
}

/** Refuses a snapshot whose format is not the one this parser reads. */
function checkSnapshot(snapshot: GcDebuggingSnapshot): void {
  const shaped =
    snapshot.nodes.length % NODE_FIELDS === 0 &&
    snapshot.edges.length % EDGE_FIELDS === 0 &&
    snapshot.roots.length % ROOT_FIELDS === 0
  if (snapshot.version === SNAPSHOT_VERSION && snapshot.type === SNAPSHOT_TYPE && shaped) return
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
  const classOf = new Map<number, string>()
  const addressOf = new Map<number, number>()
  for (let i = 0; i < snapshot.nodes.length; i += NODE_FIELDS) {
    const id = Number(snapshot.nodes[i + NODE_ID])
    classOf.set(id, snapshot.nodeClassNames[Number(snapshot.nodes[i + NODE_CLASS])]!)
    addressOf.set(id, Number(snapshot.nodes[i + NODE_ADDRESS]))
  }
  return {
    classOf,
    addressOf,
    outgoing: outgoingEdges(snapshot, classOf),
    roots: rootReasons(snapshot),
  }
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

/** What each node holds, except a `WeakRef`'s weak target. */
function outgoingEdges(
  snapshot: GcDebuggingSnapshot,
  classOf: ReadonlyMap<number, string>,
): Map<number, Step[]> {
  const outgoing = new Map<number, Step[]>()
  for (let i = 0; i < snapshot.edges.length; i += EDGE_FIELDS) {
    if (isWeakTarget(snapshot, classOf, i)) continue
    const step = { to: snapshot.edges[i + EDGE_TO]!, name: edgeName(snapshot, i) }
    listIn(outgoing, snapshot.edges[i + EDGE_FROM]!).push(step)
  }
  return outgoing
}

/** The list under this key, made when there is none. */
function listIn<T>(lists: Map<number, T[]>, key: number): T[] {
  const list = lists.get(key) ?? []
  lists.set(key, list)
  return list
}

/**
 * The roots that hold something by themselves. An object that waits for an event is one even when its last reason says that it
 * follows from another, and what it waits for is in a field of its own.
 */
function rootReasons(snapshot: GcDebuggingSnapshot): Map<number, string> {
  const reasons = new Map<number, string>()
  for (let i = 0; i < snapshot.roots.length; i += ROOT_FIELDS) {
    const reason = snapshot.labels[snapshot.roots[i + ROOT_REASON]!]!
    const activity = snapshot.labels[snapshot.roots[i + ROOT_ACTIVITY]!]!
    if (FOLLOWS_REASONS.has(reason) && activity === "") continue
    reasons.set(snapshot.roots[i + ROOT_NODE]!, activity || reason)
  }
  return reasons
}

type Reached = ReadonlyMap<number, Origin | undefined>
/** Whatever a root leads to, and on a shortest path from where. A root comes from nowhere. */
function reachedFrom({ roots, outgoing, classOf, addressOf }: Graph): Reached {
  const reached = new Map<number, Origin | undefined>()
  for (const root of roots.keys()) reached.set(root, undefined)
  const nodeAt = new Map(Array.from(addressOf, ([id, address]) => [address, id]))
  /** What a key holds as soon as it is held itself, because the map is. */
  const values = new Map<number, Step[]>()
  const reach = (from: number, { to, name }: Step): void => {
    if (!reached.has(to)) reached.set(to, { from, name })
  }
  const openMap = (map: number): void => {
    for (const entry of weakMapEntries(addressOf.get(map)!)) {
      const key = nodeAt.get(entry.key)
      const to = nodeAt.get(entry.value)
      if (key === undefined || to === undefined) continue
      const step = { to, name: "value in a WeakMap" }
      listIn(values, key).push(step)
      if (reached.has(key)) reach(key, step)
    }
  }
  // What is added on the way comes at the end, so the nearest come first.
  for (const id of reached.keys()) {
    for (const step of outgoing.get(id) ?? []) reach(id, step)
    for (const step of values.get(id) ?? []) reach(id, step)
    if (classOf.get(id) === WEAK_MAP_CLASS) openMap(id)
  }
  return reached
}

/** A path to a program that is suspended and that something holds. Its stack may hold more. */
function describeSuspended(graph: Graph, reached: Reached): string | undefined {
  for (const [id, className] of graph.classOf) {
    if (className !== SUSPENDED_CLASS) continue
    const path = describePath(graph, reached, id, "a suspended program, whose stack may hold it")
    if (path !== undefined) return path
  }
  return undefined
}

/** The way from a root to `target`, or `undefined` if none leads there. */
function describePath(
  { classOf, roots }: Graph,
  reached: Reached,
  target: number,
  name = "target",
): string | undefined {
  if (!reached.has(target)) return undefined
  const parts = [name]
  let id = target
  for (let origin = reached.get(id); origin; origin = reached.get(id)) {
    parts.push(`${classOf.get(origin.from)} -${origin.name}->`)
    id = origin.from
  }
  return parts
    .concat(`root (${roots.get(id)})`)
    .toReversed()
    .join(" ")
}
