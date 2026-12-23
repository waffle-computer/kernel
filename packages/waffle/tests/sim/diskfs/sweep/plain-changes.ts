import { bytesEqual } from "../../../../vfs/bytes.js"

/** What a change does to one value inside plain data. */
export const ChangeKind = {
  LOWER: "one lower",
  HIGHER: "one higher",
  ZERO: "zero",
  FAR: "far too high",
  FLIPPED: "flipped",
  OTHER_TEXT: "another text",
  FIRST_BYTE: "another first byte",
  LAST_BYTE: "another last byte",
  SHORTER: "one shorter",
  LONGER: "one longer",
  EMPTY: "empty",
  LAST_TWICE: "its last item twice",
  LEFT_OUT: "left out",
} as const
export type ChangeKind = (typeof ChangeKind)[keyof typeof ChangeKind]

/** One changed value. The path is empty for the whole. */
export interface PlainChange {
  readonly path: readonly string[]
  readonly kind: ChangeKind
}

/** How far each moves a number. */
const STEPS: Partial<Readonly<Record<ChangeKind, number>>> = {
  [ChangeKind.LOWER]: -1,
  [ChangeKind.HIGHER]: 1,
  [ChangeKind.FAR]: 1_000_000,
}

const NUMBER_CHANGES = [ChangeKind.LOWER, ChangeKind.HIGHER, ChangeKind.ZERO, ChangeKind.FAR]
const LIST_CHANGES = [ChangeKind.SHORTER, ChangeKind.LAST_TWICE, ChangeKind.EMPTY]
const BYTE_CHANGES = [
  ChangeKind.FIRST_BYTE,
  ChangeKind.LAST_BYTE,
  ChangeKind.SHORTER,
  ChangeKind.LONGER,
  ChangeKind.EMPTY,
]

function kindsFor(value: unknown): readonly ChangeKind[] {
  if (typeof value === "bigint" || typeof value === "number") return NUMBER_CHANGES
  if (typeof value === "boolean") return [ChangeKind.FLIPPED]
  if (typeof value === "string") return [ChangeKind.OTHER_TEXT]
  if (value instanceof Uint8Array) return BYTE_CHANGES
  return Array.isArray(value) ? LIST_CHANGES : []
}

function isPlain(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) return false
  return Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype
}

/** Every change of `value` that makes a difference. What is not plain data stays as it is. */
export function changesIn(value: unknown, path: readonly string[] = []): readonly PlainChange[] {
  const own = kindsFor(value)
    .map((kind) => ({ path, kind }))
    .filter(({ kind }) => !isSame(changedValue(value, kind), value))
  if (!isPlain(value)) return own
  const inner = Object.entries(value).flatMap(([field, held]) => {
    if (held === undefined) return []
    const at = path.concat(field)
    const inside = changesIn(held, at)
    // A flag that is not there is not set.
    if (Array.isArray(value) || held === false) return inside
    return inside.concat({ path: at, kind: ChangeKind.LEFT_OUT })
  })
  return own.concat(inner)
}

function isSame(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesEqual(a, b)
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length
  return a === b
}

/** A copy of `value` with one change. */
export function withChange(value: unknown, { path, kind }: PlainChange): unknown {
  const [field, ...rest] = path
  if (field === undefined) return changedValue(value, kind)
  const copy = Array.isArray(value) ? value.slice() : { ...(value as object) }
  put(copy as Record<string, unknown>, field, { path: rest, kind })
  return copy
}

/** The same for data that somebody else holds as well. */
export function changeInPlace(holder: object, { path, kind }: PlainChange): void {
  const [field, ...rest] = path
  const fields = holder as Record<string, unknown>
  const held = fields[field!]
  if (held instanceof Uint8Array) held.set(changedBytes(held, kind))
  else if (rest.length === 0) put(fields, field!, { path: rest, kind })
  else changeInPlace(held as object, { path: rest, kind })
}

function put(holder: Record<string, unknown>, field: string, change: PlainChange): void {
  const isWhole = change.path.length === 0
  if (isWhole && change.kind === ChangeKind.LEFT_OUT) delete holder[field]
  else holder[field] = withChange(holder[field], change)
}

function changedValue(value: unknown, kind: ChangeKind): unknown {
  if (value instanceof Uint8Array) return changedBytes(value, kind)
  if (Array.isArray(value)) return changedList(value, kind)
  if (typeof value === "bigint") return kind === ChangeKind.ZERO ? 0n : value + BigInt(STEPS[kind]!)
  if (typeof value === "number") return kind === ChangeKind.ZERO ? 0 : value + STEPS[kind]!
  return typeof value === "string" ? `${value}?` : !value
}

function changedList(value: readonly unknown[], kind: ChangeKind): readonly unknown[] {
  if (kind === ChangeKind.EMPTY) return []
  return kind === ChangeKind.SHORTER ? value.slice(0, -1) : value.concat(value.slice(-1))
}

function changedBytes(value: Uint8Array, kind: ChangeKind): Uint8Array {
  if (kind === ChangeKind.EMPTY) return new Uint8Array()
  if (kind === ChangeKind.SHORTER) return value.slice(0, -1)
  const copy = new Uint8Array(value.byteLength + (kind === ChangeKind.LONGER ? 1 : 0))
  copy.set(value)
  const at = kind === ChangeKind.FIRST_BYTE ? 0 : value.byteLength - 1
  if (kind !== ChangeKind.LONGER && value.byteLength > 0) copy[at]! ^= 1
  return copy
}
