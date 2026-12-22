import { type Collect, type Dead, type DeadRequest } from "./worker.ts"

const run = (request: DeadRequest) => {
  const worker = new Worker("/worker.js", { type: "module" })
  return new Promise<any>((resolve, reject) => {
    worker.onmessage = ({ data }) => (data.broken ? reject(new Error(data.broken)) : resolve({ worker, data }))
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(request)
  })
}
const pss = async () => Math.round((await (globalThis as any).contentMemory()).pssKiB / 1024)

;(globalThis as any).runBench = async ({ kind, turnEvery = 0, count = 1500, collect }: { kind: Dead; turnEvery?: number; count?: number; collect?: Collect }) => {
  const bell = new SharedArrayBuffer(8)
  const before = await pss()
  const alone = await run({ kind, count, turnEvery, bell, sleeps: false })
  const after = await pss()
  alone.worker.terminate()
  await new Promise((resolve) => setTimeout(resolve, 500))
  // More than 125 in all, so that a Worker needs room that only the others can make.
  const perSleeper = 20
  // Workers that ran some programs and then went to sleep. How many more can one new Worker run?
  const sleepers = []
  for (let i = 0; i < 8; i++) sleepers.push(await run({ kind, count: perSleeper, turnEvery, collect, bell, sleeps: true }))
  const beside = await run({ kind, count: 500, turnEvery, collect, bell, sleeps: false })
  const late = await pss()
  for (const { worker } of sleepers.concat(beside)) worker.terminate()
  const failedSleeper = sleepers.map(({ data }) => data.failed).find((failed) => failed)
  return { kind, turnEvery, collect, alone: alone.data, pssMiB: [before, after, late], sleepers: 8, programsPerSleeper: perSleeper, failedSleeper, besideSleepers: beside.data }
}
