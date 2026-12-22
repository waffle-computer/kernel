import { crash } from "./supervisor.ts"

;(globalThis as any).runBench = ({ kills = 150, condemn = 0.3, linger = true, workers = 4, seconds = 25 }) =>
  crash({
    workers,
    kills,
    linger,
    condemn,
    seconds,
    useLocks: true,
    start: () => new Worker("/worker.js", { type: "module" }),
    gone: (_worker, lockName) => navigator.locks.request(lockName, () => undefined).then(() => undefined),
  })
