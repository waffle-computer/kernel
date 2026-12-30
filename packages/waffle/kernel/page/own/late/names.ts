/** Names that come when a program first looks for them, for `registerLazyPaths`. */
import { Errno as StoreErrno } from "../../../tables/files.ts"
import { CannotBring } from "../../../late/pending.ts"
import type { PageFiles } from "../../page-files.ts"
import { fromStore, within } from "../files/paths.ts"
import type { Names } from "../supplies.ts"
import { calling, cannotBring } from "./callers.ts"
import { isUnder, type Registration } from "./registration.ts"
import { type Place, Places } from "./places.ts"

/** Whom to ask, and for which path. */
interface Wanted {
  readonly registration: Registration
  readonly path: string
}

/**
 * What to ask for when `path`, which has no links, is missing: the same place as the prefix spells it. When the prefix itself is
 * not there yet, the program asks for the first name on the way to it, and then only the prefix says what is wanted.
 */
function askedFor(prefix: string, { directory, missing }: Place, path: string): string | undefined {
  if (missing !== undefined) return path === within(directory, missing) ? prefix : undefined
  if (path === directory || !isUnder(directory, path)) return undefined
  return within(prefix, path.slice(within(directory, "").length))
}

export class LateNames implements Names {
  private readonly places: Places

  constructor(
    files: PageFiles,
    private readonly registrations: ReadonlySet<Registration>,
  ) {
    this.places = new Places(files, () => this.prefixes())
  }
  private prefixes(): Iterable<string> {
    return new Set(Array.from(this.registrations).flatMap(({ prefixes }) => Array.from(prefixes)))
  }
  /** Settled when programs ask for what is missing below the prefixes that there are now. */
  async ready(): Promise<void> {
    this.places.changed()
    await this.places.look()
  }

  /** Asks one after the other until the name is there. Whoever has nothing for it returns without it, or says `ENOENT`. */
  readonly name = async (path: string, signal: AbortSignal): Promise<void> => {
    const places = await this.places.look().catch(cannotBring)
    // The last answer may have brought it already, or a program has made it.
    if (await this.places.isThere(path)) return
    for (const wanted of this.whoHas(path, places)) {
      signal.throwIfAborted()
      await this.ask(wanted, signal)
      // What has come with it may have directories too. The program looks into them next.
      await this.places.look().catch(cannotBring)
      if (await this.places.isThere(path)) return
    }
  };
  /** One at a time, because a registration that ends meanwhile has no prefixes any more. */
  private *whoHas(path: string, places: ReadonlyMap<string, Place>): Generator<Wanted> {
    for (const registration of Array.from(this.registrations))
      for (const prefix of registration.prefixes) {
        const place = places.get(prefix)
        const asked = place && askedFor(prefix, place, path)
        if (asked) yield { registration, path: asked }
      }
  }
  private async ask({ registration, path }: Wanted, signal: AbortSignal): Promise<void> {
    const stop = new AbortController()
    const end = registration.begin(path, stop)
    try {
      await calling(signal, stop, (own) => registration.materialize(fromStore(path), own))
    } catch (error) {
      // The names are there by now, or nobody has them any more. The program looks again.
      if (stop.signal.aborted) return
      if (!(error instanceof CannotBring) || error.errno !== StoreErrno.NOENT) throw error
    } finally {
      end()
    }
  }

  /** Links may lead elsewhere by now, and there may be new directories. */
  readonly look = (): void => {
    // The runtime may end in the middle of it.
    if (this.registrations.size > 0) void this.places.look().catch(() => {})
  }
}

// Its files are there already when this one is loaded, see `machine.ts`.
export { startMachine } from "../machine.ts"
