import { Payload, Way, type Case } from "./worker.ts"

const compile = async (path: string) => WebAssembly.compile(await (await fetch(path)).arrayBuffer())
const answer = (worker: Worker, message: unknown) =>
  new Promise<any>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(message)
  })
const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!
const round = (value: number) => Number(value.toFixed(4))
export const summary = (samples: number[]) => {
  const sorted = samples.toSorted((a, b) => a - b)
  return { n: sorted.length, min: round(sorted[0]!), p10: round(at(sorted, 0.1)), p50: round(at(sorted, 0.5)), p95: round(at(sorted, 0.95)) }
}

const cases = (count: number): Case[] => {
  const ways = [Way.Block, Way.Spin, Way.Async, Way.Message]
  const hops = ways.flatMap((down) => ways.map((up) => ({ down, up, payload: Payload.None, count })))
  const pairs = [
    [Way.Block, Way.Block],
    [Way.Spin, Way.Spin],
    [Way.Async, Way.Block],
    [Way.Message, Way.Block],
    [Way.Message, Way.Message],
  ] as const
  const loads = [Payload.Tiny, Payload.Clear, Payload.Dash, Payload.Fork]
  const programs = pairs.flatMap(([down, up]) => loads.map((payload) => ({ down, up, payload, count })))
  const transfer = [Way.Block, Way.Message].map((up) => ({ down: Way.Message, up, payload: Payload.ForkTransfer, count }))
  const cold = [Way.Block, Way.Async, Way.Message].map((down) => ({ down, up: Way.Block, payload: Payload.Clear, count: 150, gapMs: 10 }))
  return [...hops, ...programs, ...transfer, ...cold]
}

;(globalThis as any).runBench = async ({ count = 300 }: { count?: number }) => {
  const names = { tiny: "/wat/tiny.wasm", scan: "/wat/scan.wasm", clear: "/programs/clear.wasm", dash: "/programs/dash.wasm" }
  const modules = Object.fromEntries(await Promise.all(Object.entries(names).map(async ([name, path]) => [name, await compile(path)])))
  const shared = new SharedArrayBuffer(4096)
  const snapshot = new SharedArrayBuffer(4096 + 64 * 4096)
  const { port1, port2 } = new MessageChannel()
  const parent = new Worker("/worker.js", { type: "module" })
  const child = new Worker("/worker.js", { type: "module" })
  parent.postMessage({ role: "parent", shared, snapshot, port: port1, modules }, [port1])
  child.postMessage({ role: "child", shared, snapshot, port: port2, modules }, [port2])
  await Promise.all([parent, child].map((worker) => new Promise((resolve) => (worker.onmessage = resolve))))
  const pieces = (await answer(parent, "pieces")).map((piece: any) => ({ name: piece.name, ...summary(piece.rounds), count: piece.count }))
  const rows = []
  for (const work of cases(count)) {
    const { samples, meanMs, ...row } = await answer(parent, work)
    rows.push({ ...row, meanMs: meanMs && round(meanMs), ...summary(samples) })
  }
  return { waitAsync: "waitAsync" in Atomics, isolated: crossOriginIsolated, pieces, rows }
}
