import { assertWithoutPlace } from "./places.ts"

/**
 * One spelling for each value, so equal states give equal bytes. Object keys are sorted, and a
 * missing field reads like an undefined one. Maps and sets keep their order, which a program can observe. Bytes appear as
 * a length and a digest. Errors leave out their stack, which names files on this machine.
 */
const DIGEST_CHARS = 16

const Tag = {
  BIGINT: "$bigint",
  BYTES: "$bytes",
  DATE: "$date",
  ERROR: "$error",
  MAP: "$map",
  NUMBER: "$number",
  OTHER: "$other",
  SEEN: "$seen",
  SET: "$set",
} as const

/** Names an object the caller tracks, such as a port or shared memory. */
export type NameObject = (value: object) => string | undefined

export function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex")
}

/** Of the text or the bytes in a message a trace has only this. */
function shortDigest(data: string | Uint8Array): string {
  assertWithoutPlace(typeof data === "string" ? data : latin1Of(data))
  return sha256(data).slice(0, DIGEST_CHARS)
}

const latin1Of = ({ buffer, byteOffset, byteLength }: Uint8Array): string =>
  Buffer.from(buffer, byteOffset, byteLength).toString("latin1")

function bytesOf(value: object): Uint8Array | undefined {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return value instanceof ArrayBuffer ? new Uint8Array(value) : undefined
}

function describeNumber(value: number): unknown {
  return Number.isFinite(value) && !Object.is(value, -0)
    ? value
    : { [Tag.NUMBER]: numberName(value) }
}

function numberName(value: number): string {
  return Object.is(value, -0) ? "-0" : String(value)
}

class Describer {
  private readonly seen = new Map<object, number>()

  constructor(private readonly nameObject: NameObject) {}

  describe(value: unknown): unknown {
    if (typeof value === "number") return describeNumber(value)
    if (typeof value === "bigint") return { [Tag.BIGINT]: String(value) }
    if (typeof value === "string" || typeof value === "boolean" || value === null) return value
    if (typeof value === "object") return this.describeObject(value)
    return { [Tag.OTHER]: typeof value }
  }

  private describeObject(value: object): unknown {
    const name = this.nameObject(value)
    if (name !== undefined) return { [Tag.OTHER]: name }
    const earlier = this.seen.get(value)
    if (earlier !== undefined) return { [Tag.SEEN]: earlier }
    this.seen.set(value, this.seen.size)
    const bytes = bytesOf(value)
    if (bytes) return { [Tag.BYTES]: [bytes.length, shortDigest(bytes)] }
    if (Array.isArray(value)) return Array.from(value, (item) => this.describe(item))
    if (value instanceof Error) return { [Tag.ERROR]: [value.name, value.message] }
    if (value instanceof Date) return { [Tag.DATE]: value.getTime() }
    if (value instanceof Set) return { [Tag.SET]: Array.from(value, (item) => this.describe(item)) }
    if (value instanceof Map) {
      return { [Tag.MAP]: Array.from(value, (entry) => this.describe(entry)) }
    }
    return this.describeFields(value)
  }

  private describeFields(value: object): unknown {
    const fields: [string, unknown][] = Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
    return Object.fromEntries(fields.map(([key, field]) => [key, this.describe(field)]))
  }
}

export function canonical(value: unknown, nameObject: NameObject = () => undefined): string {
  return JSON.stringify(new Describer(nameObject).describe(value))
}

/** A short digest of a value too large to print. */
export function digestOf(value: unknown, nameObject?: NameObject): string {
  return shortDigest(canonical(value, nameObject))
}
