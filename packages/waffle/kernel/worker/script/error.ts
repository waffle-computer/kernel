/** Why a Worker's script does not run. The browser gives no reason when it can't load it. */
import type { WorkerSource } from "../../../browser/worker/source.ts"
import { addressIn } from "./own.ts"

export function reasonOf(source: WorkerSource, { message }: Partial<ErrorEvent>): string {
  if (message) return message
  if (typeof source !== "function") return `cannot load ${String(source)}. The app has to serve it.`
  const address = addressIn(source)
  return address === undefined
    ? "cannot load its script. The app has to serve it."
    : `cannot load ${address}. The app's bundler has to make this file, or the option files has to say where the runtime's files are.`
}
