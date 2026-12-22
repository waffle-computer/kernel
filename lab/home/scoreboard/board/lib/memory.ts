import { readFileSync } from "node:fs"

function children(pid: number): number[] {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)
  } catch {
    return []
  }
}

function comm(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim()
  } catch {
    return ""
  }
}

function pss(pid: number): number {
  try {
    return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1] ?? 0) * 1024
  } catch {
    return 0
  }
}

/** Threads other than the main one can also own children, so walk every task. */
function allChildren(pid: number): number[] {
  try {
    const { readdirSync } = require("node:fs") as typeof import("node:fs")
    return readdirSync(`/proc/${pid}/task`).flatMap((task) => {
      try {
        return readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)
      } catch {
        return []
      }
    })
  } catch {
    return children(pid)
  }
}

/** PSS of every process under this one, which is the browser and nothing else while a session is open. */
export function browserPss(): { readonly bytes: number; readonly processes: number } {
  const queue = allChildren(process.pid).filter((pid) => comm(pid) !== "bun")
  let bytes = 0
  let processes = 0
  while (queue.length > 0) {
    const pid = queue.pop()!
    bytes += pss(pid)
    processes++
    queue.push(...allChildren(pid))
  }
  return { bytes, processes }
}

export class PssPoller {
  #peak = 0
  #count = 0
  readonly #timer: ReturnType<typeof setInterval>
  constructor(intervalMs: number) {
    this.#timer = setInterval(() => {
      this.#count++
      this.#peak = Math.max(this.#peak, browserPss().bytes)
    }, intervalMs)
  }
  stop(): { readonly peakBytes: number; readonly polls: number } {
    clearInterval(this.#timer)
    return { peakBytes: this.#peak, polls: this.#count }
  }
}
