import type { InodeRecord, NodeKind } from "../../../../vfs/types.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import type { SparseBytes } from "./sparse-bytes.js"

/** What a program can see of one name, however it was found: model, image or mounted volume. */
export interface NodeFacts {
  readonly kind: NodeKind
  /** Undefined only in the model, for a creation whose reply never arrived. */
  readonly ino?: bigint
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly nlink: number
  readonly size: number
  readonly sealed: boolean
  /** The digest a file without contents waits for. */
  readonly pending?: string
  /** File bytes, or the target of a symbolic link. Directories and pending files have none. */
  readonly content?: SparseBytes
  /** Times the model knows because a program set them. Always present on a real volume. */
  readonly atimeNs?: bigint
  readonly mtimeNs?: bigint
}

/** What an inode record says that the model knows too. One of another device names no inode. */
export function factsOf(record: InodeRecord, device: bigint): NodeFacts {
  const { kind, mode, uid, gid, atimeNs, mtimeNs, pendingDigest: pending } = record
  const ino = record.dev === device ? record.ino : undefined
  const sealed = record.inodeSealed || record.treeSealed
  const [nlink, size] = [Number(record.nlink), Number(record.size)]
  return { kind, ino, mode, uid, gid, atimeNs, mtimeNs, pending, nlink, size, sealed }
}

/** How the facts of one inode differ from what they must be. Undefined when they agree. */
export function compareFacts(expected: NodeFacts, actual: NodeFacts): string | undefined {
  const problems: string[] = []
  compareNode("it", expected, actual, (_, detail) => problems.push(detail))
  return problems.length > 0 ? problems.join(", ") : undefined
}

/** Every reachable name, keyed by its path with one character per byte. The root is "". */
export type LogicalTree = ReadonlyMap<string, NodeFacts>

const MAX_REPORTED = 8

/** How `actual` differs from what must be there. Equal trees give an empty list. */
export function compareTrees(
  expected: LogicalTree,
  actual: LogicalTree,
  phase: CheckPhase,
): readonly Violation[] {
  const found: Violation[] = []
  const report = (property: DiskProperty, detail: string) =>
    found.push({
      property: phase === CheckPhase.LIVE ? DiskProperty.LIVE_READS : property,
      phase,
      detail,
    })
  for (const [path, facts] of expected) {
    const there = actual.get(path)
    if (there) compareNode(path, facts, there, report)
    else report(DiskProperty.NAMES, `${show(path)} is missing`)
  }
  for (const [path, { kind }] of actual) {
    if (!expected.has(path)) report(DiskProperty.NAMES, `${show(path)} (${kind}) should not exist`)
  }
  compareIdentities(expected, actual, report)
  return found.slice(0, MAX_REPORTED)
}

type Report = (property: DiskProperty, detail: string) => void

function compareNode(path: string, want: NodeFacts, have: NodeFacts, report: Report): void {
  if (want.kind !== have.kind) {
    report(DiskProperty.NAMES, `${show(path)} is a ${have.kind}, not a ${want.kind}`)
    return
  }
  if (want.ino !== undefined && want.ino !== have.ino) {
    report(DiskProperty.NAMES, `${show(path)} names inode ${have.ino}, not ${want.ino}`)
  }
  for (const field of ["mode", "uid", "gid", "nlink", "size", "sealed", "pending"] as const) {
    if (want[field] === have[field]) continue
    report(DiskProperty.METADATA, `${show(path)}: ${field} is ${have[field]}, not ${want[field]}`)
  }
  for (const field of ["atimeNs", "mtimeNs"] as const) {
    if (want[field] === undefined || want[field] === have[field]) continue
    report(DiskProperty.METADATA, `${show(path)}: ${field} is ${have[field]}, not ${want[field]}`)
  }
  if (!want.content || !have.content || want.size !== have.size) return
  if (have.content.size !== want.size) {
    report(
      DiskProperty.BYTES,
      `${show(path)}: ${have.content.size} of ${want.size} bytes are there`,
    )
    return
  }
  const page = want.content.firstDifference(have.content)
  if (page !== undefined) report(DiskProperty.BYTES, `${show(path)}: page ${page} differs`)
}

/** Names of one file must stay names of one file, also when the model knows no inode number. */
function compareIdentities(expected: LogicalTree, actual: LogicalTree, report: Report): void {
  const inoOf = new Map<NodeFacts, { readonly path: string; readonly ino?: bigint }>()
  for (const [path, facts] of expected) {
    const ino = actual.get(path)?.ino
    const first = inoOf.get(facts)
    if (!first) inoOf.set(facts, { path, ino })
    else if (ino !== undefined && first.ino !== undefined && first.ino !== ino) {
      report(DiskProperty.NAMES, `${show(first.path)} and ${show(path)} are no longer one file`)
    }
  }
}

function show(path: string): string {
  return JSON.stringify(path === "" ? "/" : path)
}

export function joinPath(directory: string, name: string): string {
  return `${directory}/${name}`
}
