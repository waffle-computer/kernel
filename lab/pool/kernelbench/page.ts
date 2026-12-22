import { KERNEL_BYTES } from "../kernel/layout.ts"

const reply = (worker: Worker) =>
  new Promise<any>((resolve, reject) => {
    worker.onmessage = ({ data }) => resolve(data)
    worker.onerror = (event) => reject(new Error(event.message))
  })

async function contention(workers: number) {
  const shared = new SharedArrayBuffer(KERNEL_BYTES)
  const gate = new SharedArrayBuffer(4)
  const made = Array.from({ length: workers }, () => new Worker("/worker.js", { type: "module" }))
  await Promise.all(made.map((worker, i) => (worker.postMessage({ contention: { shared, worker: i + 1, gate, ms: 300 } }), reply(worker))))
  const results = Promise.all(made.map(reply))
  Atomics.store(new Int32Array(gate), 0, 1)
  Atomics.notify(new Int32Array(gate), 0)
  const perMs = await results
  for (const worker of made) worker.terminate()
  return { workers, pairsPerMsEach: perMs.map((value) => Math.round(value)), pairsPerMsTotal: Math.round(perMs.reduce((a, b) => a + b, 0)) }
}

;(globalThis as any).runBench = async () => {
  const files: Record<string, ArrayBuffer> = {}
  for (const name of ["clear", "cat", "dash", "find", "git"]) files[name] = await (await fetch(`/programs/${name}.wasm`)).arrayBuffer()
  const recurse = await WebAssembly.compileStreaming(fetch("/wat/recurse.wasm"))
  const worker = new Worker("/worker.js", { type: "module" })
  worker.postMessage({ files, recurse })
  const single = await reply(worker)
  worker.terminate()
  const shared = []
  for (const workers of [1, 2, 4, 8]) shared.push(await contention(workers))
  return { ...single, contention: shared }
}
