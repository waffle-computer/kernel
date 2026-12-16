import { BLOCK_SIZE } from "../types.js"
import { MAX_EXTENT_ID } from "./format.js"

/**
 * The `kind` of each request the page posts to the OPFS I/O Worker. The page graph imports this
 * module, so it freezes with the global `Object.freeze` instead of the captured runtime intrinsic;
 * no guest code reaches it.
 */
export const OpfsIoKind = Object.freeze({
  OPEN: "open",
  PROVISION: "provision",
  READ: "read",
  READ_BATCH: "read-batch",
  READ_AHEAD: "read-ahead",
  WRITE_RUNS: "write-runs",
  READ_META: "read-meta",
  PUBLISH_ROOT: "publish-root",
  TRUNCATE_EXTENT: "truncate-extent",
  RECLAIM_EXTENT: "reclaim-extent",
  /** Let go of every handle but keep the port: a later `OPEN` attaches the volume again. */
  DETACH: "detach",
  CLOSE: "close",
  CATALOG_WRITE: "catalog-write",
  CATALOG_FLUSH: "catalog-flush",
} as const)

/** Directory holding diskfs volumes in OPFS (`<root>/<workspace>`). */
export const DISKFS_OPFS_ROOT = "waffle-disks"

/** Sibling directory holding the two-slot OPFS workspace catalog (`slot-0.bin`, `slot-1.bin`). */
export const WORKSPACE_CATALOG_DIR = "waffle-workspace-catalog"

/**
 * Name prefix of the scratch file an OPFS I/O Worker creates in the OPFS root to learn how the
 * engine reports sync handle contention. It removes the file before it answers.
 */
export const CONTENTION_PROBE_PREFIX = "waffle-contention-probe-"

const WORKSPACE_CATALOG_SLOTS = Object.freeze(["slot-0.bin", "slot-1.bin"] as const)

export function workspaceCatalogSlotName(slot: 0 | 1): string {
  return WORKSPACE_CATALOG_SLOTS[slot]
}

/** File a diskfs OPFS volume creates first and holds as its ownership lease. */
export const DISKFS_OPFS_META = "meta"

/**
 * Where `meta` keeps the open-intent token, past its two superblock slots. Each opener writes and
 * flushes its own random token there before its first change to the volume, so an owner that let
 * go of the volume can tell whether anyone changed it since.
 */
export const OPEN_INTENT_OFFSET = 2 * BLOCK_SIZE
export const OPEN_INTENT_BYTES = 16

/** A diskfs OPFS extent file name: `e` and the extent ID in canonical decimal. */
const DISKFS_OPFS_EXTENT = /^e(0|[1-9]\d{0,9})$/

/** Format an extent ID as its canonical OPFS file name (`e<id>`). */
export function opfsExtentFileName(extent: number): string {
  if (!Number.isInteger(extent) || extent < 0 || extent > MAX_EXTENT_ID) {
    throw new RangeError(`Invalid diskfs extent id: ${extent}`)
  }
  return `e${extent}`
}

/** Whether `name` is a canonical diskfs OPFS extent file name (`e<id>` with u32 id). */
export function isDiskfsOpfsExtentName(name: string): boolean {
  const id = DISKFS_OPFS_EXTENT.exec(name)?.[1]
  return id !== undefined && Number(id) <= MAX_EXTENT_ID
}
