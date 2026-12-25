/** What callers say of files whose contents come later. */
import { wordsOf } from "../../../late/source.ts"
import type { PendingOrder } from "../../own/rooted/pending.ts"
import type { PendingIdentity, PendingOptions } from "../../types/pending.ts"
import { Durability } from "../../types/rooted.ts"
import { modeOf, wrong } from "./input.ts"

const SHA256 = /^[0-9a-f]{64}$/

export function pendingOrder({ mode, size, sha256 }: PendingOptions): PendingOrder {
  if (typeof size !== "bigint" || size < 0n || size > Number.MAX_SAFE_INTEGER)
    throw wrong(`No size of a file: ${size}`)
  if (typeof sha256 !== "string" || !SHA256.test(sha256))
    throw wrong("sha256 must be 64 hexadecimal digits in lower case")
  return { mode: modeOf(mode), size: Number(size), source: wordsOf(sha256) }
}
/** A copy, because the caller can change its own meanwhile. */
export function identityOf({ ino, version }: PendingIdentity): PendingIdentity {
  const { file, content } = version
  if (typeof ino === "bigint" && typeof file === "string" && typeof content === "string")
    return { ino, version: { file, content } }
  throw wrong("Not a file that a call has answered with")
}
/** Whether the caller waits until the disk has it. */
export function mustLast(durability: Durability): boolean {
  if (durability === Durability.DURABLE) return true
  if (durability === Durability.VISIBLE) return false
  throw wrong(`Unknown durability: ${String(durability)}`)
}
