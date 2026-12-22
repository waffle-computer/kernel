import { NodeKinds } from "../../../core/node-kinds.js"
import { bytesToKey, encodeBytePath } from "../../../vfs/bytes.js"
import { Errno } from "../../../vfs/errno.js"
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  MutationKind,
  type EntryVersion,
  type PreparedMutation,
} from "../../../vfs/types.js"
import { joinPath, type LogicalTree, type NodeFacts } from "./oracle/logical-tree.js"
import type { VolumeModel } from "./oracle/model.js"
import { OperationKind, type PublicOperation } from "./oracle/operations.js"
import { isSameRequest } from "./oracle/replies.js"
import type { SparseBytes } from "./oracle/sparse-bytes.js"
import { PageRequestKind, type OpenRequest, type PageRequest } from "./page-requests.js"

/**
 * What POSIX and docs/vfs.md make of each request of a page, given only the names on the volume.
 * Nothing here comes from the kernel, so it cannot repeat a mistake the kernel makes.
 */

/** What the kernel gives a root that has nothing mounted at /tmp: a directory anybody can use. */
const TMP = {
  kind: MutationKind.CREATE,
  parent: 1n,
  name: encodeBytePath("tmp"),
  nodeKind: NodeKinds.DIRECTORY,
  mode: 0o1777,
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
}

/** A page acts as root, with the usual umask of 022. */
const OWNER = { uid: 0, gid: 0 }
const FILE_MODE = 0o644
const DIRECTORY_MODE = 0o755

/** A change of the volume as far as a page can tell. How the kernel guards it is left out. */
type WantedChange =
  | PublicOperation
  | { readonly kind: typeof OperationKind.MUTATION; readonly tx: WantedMutation }

type WantedMutation<T extends PreparedMutation = PreparedMutation> = T extends unknown
  ? Pick<T, "kind"> & Partial<T>
  : never

/** The volume between two changes. */
export interface VolumeState {
  readonly model: VolumeModel
  readonly tree: LogicalTree
}

export interface Outcome {
  /** The kernel has to refuse with this. */
  readonly errno?: number
  /** The kernel has to change the volume like this, or like one of these. */
  readonly changes?: readonly WantedChange[]
  /** The request may need more changes after this one. */
  readonly isStep?: boolean
  /** The request can also succeed without the change. */
  readonly isOptional?: boolean
  readonly value?: boolean | number | SparseBytes
  /** The version of the file that was read, as far as it is known. */
  readonly version?: KnownVersion
  /** The file that an open found. */
  readonly ino?: bigint
}

/** The parts of a version, without what is the same for the whole volume. */
export type KnownVersion = Partial<EntryVersion>

/** A name on the volume. */
interface Place {
  readonly parent: bigint
  readonly name: Uint8Array
  /** What has the name now. */
  readonly entry: NodeFacts | undefined
}

const MISSING: Outcome = { errno: Errno.ENOENT }
const TAKEN: Outcome = { errno: Errno.EEXIST }
const NOTHING_TO_DO: Outcome = {}

/** What has to come of `request` in `state`. `inosOf` knows which files a handle may be of. */
export function expectedOutcome(
  request: PageRequest,
  state: VolumeState,
  inosOf: (file: OpenRequest) => readonly bigint[],
): Outcome {
  const { tree } = state
  switch (request.kind) {
    case PageRequestKind.MOUNT:
      if (tree.has(joinPath("", "tmp"))) return NOTHING_TO_DO
      return { ...change(TMP), isStep: true, isOptional: true }
    case PageRequestKind.OPEN:
      return at(tree, request.path, open)
    case PageRequestKind.WRITE: {
      const { file, offset, bytes } = request
      const write = { kind: MutationKind.WRITE, offset, bytes, append: false }
      const changes = inosOf(file).map((inode) => mutation({ ...write, inode }))
      return { changes, value: bytes.byteLength }
    }
    case PageRequestKind.TRUNCATE: {
      const { file, size } = request
      const truncate = { kind: MutationKind.TRUNCATE, size }
      return { changes: inosOf(file).map((inode) => mutation({ ...truncate, inode })) }
    }
    case PageRequestKind.REPLACE_FILE:
      return at(tree, request.path, ({ parent, name }) => {
        const { bytes, operation: opId } = request
        const file = { bytes, mode: FILE_MODE, ...OWNER, sealed: false }
        const kind = OperationKind.INSTALL_FILE
        return publish(state, { kind, ...file, parent, name, opId, isConditional: false })
      })
    case PageRequestKind.REPLACE_CONTENT:
      return at(tree, followed(tree, request.path), ({ parent, name, entry }) => {
        const { bytes, operation: opId } = request
        // What was done under the same ID stands, whatever has the name now.
        const isKnown = state.model.receiptOf(opId) !== undefined
        if (entry?.kind !== NodeKinds.FILE && !isKnown) return MISSING
        const kind = OperationKind.REPLACE_CONTENT
        const content = { bytes, fill: false, isConditional: false }
        return publish(state, { kind, ...content, parent, name, opId })
      })
    case PageRequestKind.MKDIR:
      if (request.recursive) return makeMissing(tree, request.path)
      return at(tree, request.path, (place) => (place.entry ? TAKEN : makeDirectory(place)))
    case PageRequestKind.RENAME:
      return at(tree, request.from, (from) =>
        at(tree, request.to, (to) => rename(from, to, request.exchange)),
      )
    case PageRequestKind.UNLINK:
      return at(tree, request.path, ({ parent, name, entry }) =>
        entry
          ? { ...change({ kind: MutationKind.UNLINK, parent, name }), value: true }
          : { value: false },
      )
    case PageRequestKind.RMDIR:
      return at(tree, request.path, ({ parent, name, entry }) => {
        if (!entry) return MISSING
        if (!isEmpty(tree, request.path)) return { errno: Errno.ENOTEMPTY }
        return change({ kind: MutationKind.RMDIR, parent, name })
      })
    case PageRequestKind.LINK:
      return at(tree, request.from, (from) => at(tree, request.to, (to) => link(from, to)))
    case PageRequestKind.SYMLINK:
      return at(tree, request.path, ({ parent, name, entry }) => {
        if (entry) return TAKEN
        const target = encodeBytePath(request.target)
        return change({ kind: MutationKind.SYMLINK, parent, name, target, ...OWNER })
      })
    case PageRequestKind.CHMOD:
      return at(tree, followed(tree, request.path), ({ entry }) => {
        if (entry?.kind !== NodeKinds.FILE) return MISSING
        return change({ kind: MutationKind.CHMOD, inode: entry.ino!, mode: request.mode })
      })
    case PageRequestKind.READ_FILE:
      return at(tree, followed(tree, request.path), ({ entry }) =>
        entry?.kind === NodeKinds.FILE
          ? { value: entry.content, version: versionAt(tree, request.path) }
          : MISSING,
      )
    case PageRequestKind.SYNC:
    case PageRequestKind.HANDLE:
      return NOTHING_TO_DO
  }
}

/** Where a path leads. A page's links point to a name beside them, and never to another link. */
function followed(tree: LogicalTree, path: string): string {
  const entry = tree.get(joinPath("", path))
  if (entry?.kind !== NodeKinds.SYMLINK) return path
  const directory = path.slice(0, path.lastIndexOf("/") + 1)
  return directory + bytesToKey(entry.content!.toBytes())
}

/** The version of what `path` leads to, as far as an answer of the volume told it. */
export function versionAt(tree: LogicalTree, path: string): KnownVersion {
  const end = joinPath("", followed(tree, path))
  const split = end.lastIndexOf("/")
  const { stamp } = tree.get(end) ?? {}
  const entry = tree.get(end.slice(0, split))?.nameVersions?.get(end.slice(split + 1))
  return {
    ...(entry !== undefined && { entry }),
    ...(stamp && {
      file: stamp.fileIdentity,
      content: stamp.contentVersion,
      metadata: stamp.metadataVersion,
    }),
  }
}

/** Every path needs the directory it is in. */
function at(tree: LogicalTree, path: string, then: (place: Place) => Outcome): Outcome {
  const steps = path.split("/")
  const name = steps.pop()!
  const above = steps.reduce(joinPath, "")
  const directory = tree.get(above)
  if (!directory) return MISSING
  // Its number is known: nothing below it can change before its creation is answered.
  const parent = directory.ino!
  return then({ parent, name: encodeBytePath(name), entry: tree.get(joinPath(above, name)) })
}

function open({ parent, name, entry }: Place): Outcome {
  if (entry?.kind === NodeKinds.FILE) return { ino: entry.ino }
  // Opened by a page for writing, a name has to be the file itself.
  if (entry) return { errno: Errno.ELOOP }
  const file = { nodeKind: NodeKinds.FILE, mode: FILE_MODE, ...OWNER }
  return change({ kind: MutationKind.CREATE, parent, name, ...file })
}

/** An ID that already stands for something else is refused. The same again is answered again. */
function publish({ model }: VolumeState, operation: PublicOperation): Outcome {
  const receipt = model.receiptOf(operation.opId!)
  if (receipt && !isSameRequest(receipt.request, operation)) return { errno: Errno.EINVAL }
  return { changes: [operation] }
}

function makeDirectory({ parent, name }: Place): Outcome {
  const directory = { nodeKind: NodeKinds.DIRECTORY, mode: DIRECTORY_MODE, ...OWNER }
  return change({ kind: MutationKind.CREATE, parent, name, exclusive: true, ...directory })
}

/** Make the first directory on the way that is missing. */
function makeMissing(tree: LogicalTree, path: string): Outcome {
  const steps = path.split("/")
  const paths = steps.map((_, index) => steps.slice(0, index + 1).join("/"))
  const missing = paths.find((below) => !tree.has(joinPath("", below)))
  return missing === undefined
    ? NOTHING_TO_DO
    : { ...at(tree, missing, makeDirectory), isStep: true }
}

function rename(from: Place, to: Place, exchange: boolean): Outcome {
  if (!from.entry || (exchange && !to.entry)) return MISSING
  return change({
    kind: MutationKind.RENAME,
    fromParent: from.parent,
    fromName: from.name,
    toParent: to.parent,
    toName: to.name,
    noReplace: false,
    exchange,
  })
}

function link(from: Place, to: Place): Outcome {
  if (!from.entry) return MISSING
  if (to.entry) return TAKEN
  const targetIno = from.entry.ino!
  return change({ kind: MutationKind.LINK, parent: to.parent, name: to.name, targetIno })
}

function isEmpty(tree: LogicalTree, path: string): boolean {
  const below = joinPath(joinPath("", path), "")
  return !Array.from(tree.keys()).some((name) => name.startsWith(below))
}

function change(tx: WantedMutation): Outcome {
  return { changes: [mutation(tx)] }
}

function mutation(tx: WantedMutation): WantedChange {
  return { kind: OperationKind.MUTATION, tx }
}
