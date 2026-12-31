/** What a caller says about files and pipes of a listener. It is read once, checked and copied before anything waits. */
import { EINVAL } from "../../../../../core/control/errno.ts"
import { isCanonicalPath } from "../../../../../core/path-bytes.ts"
import { toStore } from "../../files/paths.ts"
import { KernelError } from "../../../../tables/kernel-error.ts"

/** The most that one read or write of a pipe, or one message, may bring or take. */
export const MOST_BYTES = 65_536
/** As in Linux, where six more bytes say that it is a memfd. */
const LONGEST_MEMFD_NAME = 249
/** What programs see of one that the service has given no name. */
const DEFAULT_MEMFD_NAME = "host"
/** One name in a directory. */
const LONGEST_FILE_NAME = 255

const wrong = (what: string): KernelError => new KernelError(EINVAL, `wrong ${what}`)

export function lengthOf(length: number): number {
  if (!Number.isInteger(length) || length <= 0 || length > MOST_BYTES) throw wrong("length")
  return length
}
/** The page's own copy, without what else is in the caller's buffer. */
export function pipeBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(data instanceof Uint8Array)) throw wrong("bytes for a pipe")
  lengthOf(data.length)
  return new Uint8Array(data)
}
export function memfdBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(data instanceof Uint8Array)) throw wrong("bytes for a file in memory")
  return new Uint8Array(data)
}
export function memfdName(name: unknown = DEFAULT_MEMFD_NAME): Uint8Array<ArrayBuffer> {
  if (typeof name !== "string") throw wrong("name for a file in memory")
  const bytes = new TextEncoder().encode(name)
  if (bytes.length > LONGEST_MEMFD_NAME || bytes.includes(0))
    throw wrong("name for a file in memory")
  return bytes
}
/** As the store has it. It is one name in the directory, and no way out of that. */
export function fileName(name: string): string {
  const isName = typeof name === "string" && !/[/\0]/.test(name) && !["", ".", ".."].includes(name)
  const inStore = isName && isCanonicalPath(name) ? toStore(name).slice(1) : ""
  if (inStore.length === 0 || inStore.length > LONGEST_FILE_NAME) throw wrong("name of a file")
  return inStore
}
export function offsetOf(offset: bigint): bigint {
  if (typeof offset !== "bigint" || offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER))
    throw wrong("offset")
  return offset
}
