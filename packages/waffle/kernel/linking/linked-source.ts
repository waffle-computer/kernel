/** The bytes of a program with libraries, for `registerProgram`. Nothing is loaded before somebody first runs it. */
import type { LinkMemberSource } from "../../link/check.ts"
import { ownBytes } from "../../core/own-bytes.ts"

/** Bytes, or a function that gets them. Nobody may change what it answers before the program is loaded. */
type Bytes = Uint8Array | ((signal: AbortSignal) => Uint8Array | Promise<Uint8Array>)
/** The core or a library. Its messages name it by its `id`. */
export interface LinkedMember extends Omit<LinkMemberSource, "source"> {
  readonly source: Bytes
}
export interface LinkedProgram {
  readonly core: LinkedMember
  readonly libraries: readonly LinkedMember[]
  /** The core's function that libraries get their memory from: `(bytes, alignment) => address`, or 0 when there is none. */
  readonly reserve: string
}

/** All parts come side by side. When one fails, the others are told to stop. */
export function linkedSource(
  program: LinkedProgram,
): (signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>> {
  // The app may change its own plan and bytes later.
  const core = keep(program.core)
  const libraries = program.libraries.map(keep)
  const { reserve } = program
  return async (signal) => {
    const failing = new AbortController()
    const either = AbortSignal.any([signal, failing.signal])
    const bring = async (member: LinkedMember): Promise<LinkMemberSource> => ({
      ...member,
      source: await bytesOf(member, either),
    })
    try {
      const [{ mergeLinked }, main, ...others] = await Promise.all([
        import("./merge.ts"),
        bring(core),
        ...libraries.map(bring),
      ])
      signal.throwIfAborted()
      return await mergeLinked({ core: main, libraries: others, reserve })
    } catch (error) {
      failing.abort(error)
      throw error
    }
  }
}
const keep = (member: LinkedMember): LinkedMember => ({
  ...member,
  source: typeof member.source === "function" ? member.source : ownBytes(member.source),
  initializeMemory: member.initializeMemory.slice(),
  initialize: member.initialize.slice(),
})
async function bytesOf({ id, source }: LinkedMember, signal: AbortSignal): Promise<Uint8Array> {
  const bytes: unknown = typeof source === "function" ? await source(signal) : source
  if (bytes instanceof Uint8Array) return bytes
  throw new TypeError(`link ${id}: its source must return bytes`)
}
