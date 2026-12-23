import type { InodeRecord, NodeKind } from "../../../../vfs/types.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import type { SparseBytes } from "./sparse-bytes.js"

/**
 * What only the volume can say of an inode: its clock, its versions and its counts. The versions are
 * without what is the same for the whole volume.
 */
export interface InodeStamp {
  readonly ctimeNs: bigint
  readonly blocks: bigint
  readonly dirRevision: bigint
  readonly inodeSealed: boolean
  readonly treeSealed: boolean
  readonly fileIdentity: string
  readonly contentVersion: string
  readonly metadataVersion: string
}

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
  /** The model knows a time once a program set it or was told it. A real volume always does. */
  readonly atimeNs?: bigint
  readonly mtimeNs?: bigint
  /** The model knows it from an answer, until the next change of the inode. */
  readonly stamp?: InodeStamp
  /** The versions of the names in a directory, as far as they are known. A listing has none. */
  readonly nameVersions?: ReadonlyMap<string, string>
}

/** A version token without the name of its volume: what it counts, and the number. */
export function versionIn(token: string): string {
  return token.split(":").slice(-2).join(":")
}

/** What an inode record says that the model knows too. One of another device names no inode. */
export function factsOf(record: InodeRecord, device: bigint): NodeFacts {
  const { kind, mode, uid, gid, atimeNs, mtimeNs, pendingDigest: pending } = record
  const ino = record.dev === device ? record.ino : undefined
  const sealed = record.inodeSealed || record.treeSealed
  const [nlink, size] = [Number(record.nlink), Number(record.size)]
  const { ctimeNs, blocks, dirRevision, inodeSealed, treeSealed } = record
  const stamp = {
    ctimeNs,
    blocks,
    dirRevision,
    inodeSealed,
    treeSealed,
    fileIdentity: versionIn(record.fileIdentity),
    contentVersion: versionIn(record.contentVersion),
    metadataVersion: versionIn(record.metadataVersion),
  }
  return { kind, ino, mode, uid, gid, atimeNs, mtimeNs, pending, nlink, size, sealed, stamp }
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
    const isRight = want[field] === undefined || want[field] === have[field]
    if (isRight && have[field] !== undefined) continue
    report(DiskProperty.METADATA, `${show(path)}: ${field} is ${have[field]}, not ${want[field]}`)
  }
  compareStamps(path, want, have, report)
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

/** What an answer said of an inode has to be what the volume keeps and reads. */
function compareStamps(path: string, want: NodeFacts, have: NodeFacts, report: Report): void {
  for (const [field, value] of Object.entries(want.stamp ?? {})) {
    const there = have.stamp?.[field as keyof InodeStamp]
    if (!have.stamp || there === value) continue
    report(DiskProperty.METADATA, `${show(path)}: ${field} is ${there}, not ${value}`)
  }
  for (const [name, version] of want.nameVersions ?? []) {
    const there = have.nameVersions?.get(name)
    // A name that is not there at all is missing from the tree.
    if (there === undefined || there === version) continue
    report(
      DiskProperty.METADATA,
      `${show(joinPath(path, name))}: its name is ${there}, not ${version}`,
    )
  }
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
