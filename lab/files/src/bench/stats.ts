export interface Summary { readonly n: number; readonly p50: number; readonly p95: number; readonly min: number; readonly max: number }
export function summary(samples: readonly number[]): Summary {
  const s = samples.toSorted((a, b) => a - b)
  const at = (q: number): number => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]!
  const r = (x: number): number => Math.round(x * 1e4) / 1e4
  return { n: s.length, p50: r(at(0.5)), p95: r(at(0.95)), min: r(s[0]!), max: r(s.at(-1)!) }
}
/** Mean time of one of `count` calls, in ms. For calls shorter than the clock's step. */
export function perCall(count: number, call: (i: number) => void): number {
  const started = performance.now()
  for (let i = 0; i < count; i++) call(i)
  return (performance.now() - started) / count
}
