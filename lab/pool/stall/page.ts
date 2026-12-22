import { stall } from "./ring.ts"

;(globalThis as any).runBench = ({ workers = 8, rings = 1, perTurn = 1, pages = 130, napMs = 0, seconds = 8 }) =>
  stall({ workers, rings, perTurn, pages, napMs, seconds, start: () => new Worker("/worker.js", { type: "module" }) })
