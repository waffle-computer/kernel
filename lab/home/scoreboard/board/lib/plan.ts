import { CASES, type CaseId } from "./cases.ts"

/** Split cases over page loads so that no guest starts more than `maxForks` processes. */
export function planPages(ids: readonly CaseId[], samples: number, maxForks?: number): { ids: CaseId[]; samples: number }[] {
  if (!maxForks) return [{ ids: ids.slice(), samples }]
  const pages: { ids: CaseId[]; samples: number }[] = []
  let shared: CaseId[] = []
  let used = 0
  const flush = (): void => {
    if (shared.length > 0) pages.push({ ids: shared, samples })
    shared = []
    used = 0
  }
  for (const id of ids) {
    const spec = CASES.find((c) => c.id === id)!
    const forks = spec.forks * (spec.once ? 1 : samples + 1)
    if (forks > maxForks) {
      const perPage = Math.max(1, Math.floor(maxForks / spec.forks) - 1)
      for (let left = samples; left > 0; left -= perPage) pages.push({ ids: [id], samples: Math.min(left, perPage) })
      continue
    }
    if (used + forks > maxForks) flush()
    shared.push(id)
    used += forks
  }
  flush()
  return pages
}
