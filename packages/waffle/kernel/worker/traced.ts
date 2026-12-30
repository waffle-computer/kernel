/** Prints every call of the programs of a Worker, with its arguments and its result. */
import type { WorkerCalls } from "./task/binding.ts"
import type { Task } from "./task/task.ts"

function brief(value: unknown): string {
  if (value instanceof Uint8Array) return `${value.length}b`
  if (typeof value === "string") return value
  return typeof value === "object" ? "{}" : `${value as number | bigint | boolean | undefined}`
}

const QUIET = new Set(["gone", "deliverable", "spent", "isStopped", "stops"])
export function traced<C extends WorkerCalls>(
  calls: C,
  worker: number,
  trace: (line: string) => void,
): C {
  return new Proxy(calls, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown
      if (typeof value !== "function" || QUIET.has(String(name))) return value
      return (p: Task, ...rest: unknown[]) => {
        const result = (value as (...args: unknown[]) => unknown).call(target, p, ...rest)
        const shown = rest.map(brief)
        trace(`${worker}/${p?.slot} ${String(name)}(${shown.join(", ")}) = ${brief(result)}\n`)
        return result
      }
    },
  })
}
