/** Why a Worker's script does not run. The browser gives no reason when it can't load it. */
import type { WorkerSource } from "../../browser/worker/source.ts"

export function reasonOf(source: WorkerSource, { message }: Partial<ErrorEvent>): string {
  if (message) return message
  const script = typeof source === "function" ? "its script" : String(source)
  return `cannot load ${script}. The app has to serve it.`
}
