import type { StorageEntry } from "../storage-allocation.js"
import type { CollectorPolicy } from "./collector.js"
import { record, strings } from "./protocol.js"

const OWNED_DATABASE_PREFIX = "waffle-diskfs-"

export function ownedDatabaseName(name: string): string {
  return `${OWNED_DATABASE_PREFIX}${name}`
}

export function listIds(value: unknown): string[] {
  if (!record(value) || !strings(value.opfs)) throw new Error("Invalid storage list backend arrays")
  const ids = value.opfs.map((label) => `opfs: ${label}`)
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
  if (entry.kind !== "opfs-directory") throw new Error("Allocation not owned by OPFS storage suite")
  const id = runningCaseIds.find((caseId) => caseId.startsWith("opfs:"))
  if (!id) throw new Error("Allocation outside running storage case")
  const logical = logicalDirectory(entry.name)
  if (!logical.startsWith(`bun-wasm-opfs-test-${run}-`))
    throw new Error("Allocation not owned by this run and backend")
}
function invalid(detail: string): never {
  throw new Error(detail)
}
function logicalDirectory(name: string): string {
  if (!name.startsWith("bun-wasm-")) invalid("Invalid OPFS directory prefix")
  let logical: unknown
  try {
    logical = JSON.parse(atob(name.slice(9).replaceAll("-", "+").replaceAll("_", "/")))
  } catch {
    invalid("Invalid encoded OPFS allocation")
  }
  if (typeof logical !== "string") invalid("Invalid OPFS logical name")
  const encoded = btoa(JSON.stringify(logical))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
  if (name !== `bun-wasm-${encoded}`) invalid("Noncanonical OPFS directory name")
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
      entry.kind !== "indexeddb" ||
      entry.name !== ownedDatabaseName(`${prefix}-${run}`)
    )
      throw new Error("Allocation is not the exact database owned by this running case")
  }
}
