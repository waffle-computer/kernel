import {
  encodeOpfsDirectory,
  OPFS_TEST_PREFIX,
  STORAGE_ALLOCATION_PREFIX,
  type StorageEntry,
} from "../storage-allocation.js"
import type { CollectorPolicy } from "./collector.js"
import { record, strings } from "./protocol.js"

/** The case IDs in the storage Worker's list answer, `ListedTests`. */
export function listIds(value: unknown): string[] {
  if (!record(value) || !record(value.tests) || !strings(value.tests.opfs))
    throw new Error("Invalid storage list backend arrays")
  if (!strings(value.profileOnDisk)) throw new Error("Invalid storage list profile array")
  const ids = value.tests.opfs.map((label) => `opfs: ${label}`)
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate storage list IDs")
  return ids
}
function validateStorageAllocation(
  entry: StorageEntry,
  runningCaseIds: readonly string[],
  run: string,
): void {
  if (entry.kind === "service-worker")
    throw new Error("Storage policy does not own service workers")
  const id = runningCaseIds.find((caseId) => caseId.startsWith("opfs:"))
  if (!id) throw new Error("Allocation outside running storage case")
  const logical = logicalDirectory(entry.name)
  if (!logical.startsWith(`${OPFS_TEST_PREFIX}${run}-`))
    throw new Error("Allocation not owned by this run and backend")
}
function invalid(detail: string): never {
  throw new Error(detail)
}
function logicalDirectory(name: string): string {
  if (!name.startsWith(STORAGE_ALLOCATION_PREFIX)) invalid("Invalid OPFS directory prefix")
  let logical: unknown
  try {
    logical = JSON.parse(
      atob(name.slice(STORAGE_ALLOCATION_PREFIX.length).replaceAll("-", "+").replaceAll("_", "/")),
    )
  } catch {
    invalid("Invalid encoded OPFS allocation")
  }
  if (typeof logical !== "string") invalid("Invalid OPFS logical name")
  if (name !== encodeOpfsDirectory(logical)) invalid("Noncanonical OPFS directory name")
  return logical
}
export const storagePolicy: CollectorPolicy = {
  listIds,
  allocation: validateStorageAllocation,
  check() {},
}

export function ownedDatabase(prefix: string): NonNullable<CollectorPolicy["allocation"]> {
  if (!prefix || prefix.length > 900) throw new Error("Invalid database prefix")
  return (entry, runningCaseIds, run) => {
    if (
      !runningCaseIds.length ||
      entry.kind !== "opfs-directory" ||
      entry.name !== `${prefix}-${run}`
    )
      throw new Error("Allocation is not the exact OPFS workspace owned by this running case")
  }
}
