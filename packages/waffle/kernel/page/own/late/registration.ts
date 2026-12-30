/** One call of `registerLazyPaths`: whom to ask for missing names, and below which prefixes. */
import type { LazyPathMaterializer } from "../../types/files.ts"
import { bare, straight, toStore, within } from "../files/paths.ts"

/** As the store has it, without a slash at its end. */
export const prefixOf = (path: string): string => straight(toStore(path))
/** Whether `path` is `prefix` or below it. Both have no slash at their end. */
export const isUnder = (prefix: string, path: string): boolean =>
  path === prefix || path.startsWith(within(bare(prefix), ""))

/** Somebody is being asked for this name. */
interface Flight {
  readonly path: string
  readonly stop: AbortController
}

export class Registration {
  readonly prefixes: Set<string>
  private readonly flights = new Set<Flight>()

  constructor(
    prefixes: readonly string[],
    readonly materialize: LazyPathMaterializer,
  ) {
    this.prefixes = new Set(prefixes.map(prefixOf))
  }
  /** Notes that `path` is being asked for. Answers how to end that. */
  begin(path: string, stop: AbortController): () => void {
    const flight = { path, stop }
    this.flights.add(flight)
    return () => this.flights.delete(flight)
  }
  /** All that these prefixes have is there. Whoever waits for something below them looks again. */
  done(prefixes: readonly string[]): void {
    const all = prefixes.map(prefixOf)
    for (const prefix of all) this.prefixes.delete(prefix)
    for (const { path, stop } of this.flights)
      if (all.some((prefix) => isUnder(prefix, path))) stop.abort()
  }
  end(): void {
    this.prefixes.clear()
    for (const { stop } of this.flights) stop.abort()
  }
}
