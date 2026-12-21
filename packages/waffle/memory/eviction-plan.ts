import { objectFreeze } from "../proc/intrinsics/core.js"
import type { Holder } from "./charges.js"

export const EvictionKind = objectFreeze({
  FINISHED: "finished",
  IDLE_POOL: "idle-pool",
} as const)

export type EvictionPlanItem =
  | { readonly kind: typeof EvictionKind.FINISHED; readonly holder: Holder }
  | {
      readonly kind: typeof EvictionKind.IDLE_POOL
      readonly evict: () => void
      readonly holders: readonly Holder[]
    }

export interface EvictionCandidate {
  readonly item: EvictionPlanItem
  readonly totalBytes: number
}

interface EvictionBucket {
  readonly size: number
  readonly items: EvictionPlanItem[]
}

interface EvictionSearchState {
  readonly buckets: readonly EvictionBucket[]
  readonly suffix: readonly number[]
  readonly failed: readonly Set<number>[]
  readonly picked: EvictionPlanItem[]
  readonly missing: number
  readonly allowed: number
}

function appendPrefix<T>(target: T[], source: readonly T[], count: number): void {
  for (let i = 0; i < count; i++) target.push(source[i]!)
}

function greedyEvictionPlan(
  candidates: readonly EvictionCandidate[],
  missing: number,
  allowed: number,
): EvictionPlanItem[] | undefined {
  const plan: EvictionPlanItem[] = []
  let remainingAllowed = allowed
  let remainingMissing = missing
  for (const candidate of candidates) {
    if (candidate.totalBytes > remainingAllowed) continue
    plan.push(candidate.item)
    remainingAllowed -= candidate.totalBytes
    remainingMissing -= candidate.totalBytes
    if (remainingMissing <= 0) return plan
  }
  return undefined
}

function buildEvictionBuckets(candidates: readonly EvictionCandidate[]): EvictionBucket[] {
  const bySize = new Map<number, EvictionPlanItem[]>()
  for (const candidate of candidates) {
    const group = bySize.get(candidate.totalBytes)
    if (group) group.push(candidate.item)
    else bySize.set(candidate.totalBytes, [candidate.item])
  }
  const buckets = Array.from(bySize, ([size, items]) => ({ size, items }))
  buckets.sort((a, b) => b.size - a.size)
  return buckets
}

function suffixByteTotals(buckets: readonly EvictionBucket[]): number[] {
  const totals = Array.from({ length: buckets.length + 1 }, () => 0)
  for (let i = buckets.length - 1; i >= 0; i--) {
    const bucket = buckets[i]!
    totals[i] = totals[i + 1]! + bucket.size * bucket.items.length
  }
  return totals
}

function searchEvictionStep(state: EvictionSearchState, index: number, sum: number): boolean {
  if (sum >= state.missing) return true
  if (index >= state.buckets.length || sum + state.suffix[index]! < state.missing) return false
  const visited = state.failed[index]!
  if (visited.has(sum)) return false
  const bucket = state.buckets[index]!
  const maxTake = Math.min(bucket.items.length, Math.floor((state.allowed - sum) / bucket.size))
  if (sum + maxTake * bucket.size >= state.missing) {
    const need = Math.ceil((state.missing - sum) / bucket.size)
    appendPrefix(state.picked, bucket.items, need)
    return true
  }
  const tailMax = state.suffix[index + 1]!
  for (let take = maxTake; take >= 0; take--) {
    const nextSum = sum + take * bucket.size
    if (nextSum + tailMax < state.missing) break
    const mark = state.picked.length
    appendPrefix(state.picked, bucket.items, take)
    if (searchEvictionStep(state, index + 1, nextSum)) return true
    state.picked.length = mark
  }
  visited.add(sum)
  return false
}

/**
 * Selects a pure eviction plan whose combined bytes lie in `[missing, allowed]`. Prefers
 * oldest-first greedy selection when feasible, then falls back to single-candidate and exact
 * subset-sum search across distinct size buckets so mixed slab sizes never cause order-dependent
 * refusals.
 */
export function selectEvictionPlan(
  candidates: readonly EvictionCandidate[],
  missing: number,
  allowed: number,
): readonly EvictionPlanItem[] | undefined {
  if (missing > allowed || candidates.length === 0) return undefined
  const greedy = greedyEvictionPlan(candidates, missing, allowed)
  if (greedy) return greedy
  for (const candidate of candidates) {
    if (candidate.totalBytes >= missing) return [candidate.item]
  }
  const buckets = buildEvictionBuckets(candidates)
  const suffix = suffixByteTotals(buckets)
  if (suffix[0]! < missing) return undefined
  const picked: EvictionPlanItem[] = []
  const failed = buckets.map(() => new Set<number>())
  const found = searchEvictionStep({ buckets, suffix, failed, picked, missing, allowed }, 0, 0)
  return found ? picked : undefined
}
