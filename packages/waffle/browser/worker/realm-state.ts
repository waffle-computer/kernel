import { installSharedControlAllocator } from "../../memory/allocator.js"
import { observeWorkerParks, observeWorkerWrites } from "../../proc/intrinsics/core.js"

/**
 * What a program Worker installs for its image in modules that a device file contains too. In a
 * `waffle()` build each device file has its own copy of them. Every other build shares one copy.
 */
export const realmState = {
  installSharedControlAllocator,
  observeWorkerParks,
  observeWorkerWrites,
} as const
export type RealmState = typeof realmState
