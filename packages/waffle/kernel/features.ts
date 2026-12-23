/**
 * Every feature that is not part of the kernel's core. Each one says in the `install.ts` of its own folder what it adds, and
 * this is the only list of them. What a prompt does not need loads the rest of its code when a program first asks for it.
 */
import { apps } from "./apps/install.ts"
import { modules } from "./core.ts"
import { devices } from "./devices/install.ts"
import type { Feature } from "./feature.ts"
import { graphics } from "./graphics/install.ts"
import { preview } from "./preview/install.ts"
import { queuedSignals } from "./queued-signals/install.ts"
import { semaphores } from "./semaphores/install.ts"
import { sharedMemory } from "./shared-memory/install.ts"
import { sound } from "./sound/install.ts"
import { timers } from "./timers/install.ts"

const FEATURES: readonly Feature[] = [
  semaphores,
  sharedMemory,
  queuedSignals,
  timers,
  apps,
  preview,
  devices,
  graphics,
  sound,
]
const added = new Set<Feature>()

/** Adds them to every kernel that this page or Worker makes from now on. Whoever makes one calls this first, and as often as they like. */
export function addFeatures(features: readonly Feature[] = FEATURES): void {
  for (const feature of features) {
    if (added.has(feature)) continue
    added.add(feature)
    if (feature.tables) modules.kernel.push(feature.tables)
    if (feature.calls) modules.calls.push(feature.calls)
    if (feature.imports) modules.imports.push(feature.imports)
  }
}
