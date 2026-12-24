/** What callers want of a file or link that replaces another one. Everything is checked and copied before the call waits. */
import type { Order } from "../../own/rooted/replacing.ts"
import {
  type BytePath,
  type CompletePublishOptions,
  Durability,
  type PublishOptions,
  type SymlinkPublishOptions,
} from "../../types/rooted.ts"
import { pathOf, versionOf, wrong } from "./input.ts"

const LONGEST_OPERATION = 256
const LARGEST_SIZE = 2n ** 64n - 1n

export function operationOf(operation: string): string {
  const isName = typeof operation === "string" && operation !== "" && operation.isWellFormed()
  if (isName && operation.length <= LONGEST_OPERATION) return operation
  throw wrong("An operation needs a name of at most 256 characters")
}
function mustBeSwitch(name: string, value: boolean | undefined): void {
  if (value !== undefined && typeof value !== "boolean") throw wrong(`${name} is on or off`)
}
function sizeOf(size: bigint): bigint {
  if (typeof size === "bigint" && size >= 0n && size <= LARGEST_SIZE) return size
  throw wrong(`No size of a file: ${size}`)
}

export function linkOrder(path: BytePath, options: SymlinkPublishOptions<Durability>): Order {
  const { operation, durability, exclusive, ifVersion } = options
  if (durability !== Durability.VISIBLE && durability !== Durability.DURABLE)
    throw wrong(`Unknown durability: ${String(durability)}`)
  mustBeSwitch("exclusive", exclusive)
  if (ifVersion !== undefined && exclusive !== undefined)
    throw wrong("A new file has no version that could be expected")
  return {
    operation: operationOf(operation),
    isDurable: durability === Durability.DURABLE,
    path: pathOf(path),
    follow: false,
    ...(exclusive !== undefined && { exclusive }),
    ...(ifVersion !== undefined && { ifVersion: versionOf(ifVersion) }),
  }
}
export function fileOrder(
  path: BytePath,
  options: PublishOptions<Durability> | CompletePublishOptions<Durability>,
): Order {
  const { followFinalSymlink = false, ifSize, ifSingleLink } = options
  const order = linkOrder(path, options)
  mustBeSwitch("followFinalSymlink", followFinalSymlink)
  mustBeSwitch("ifSingleLink", ifSingleLink)
  if (order.path.endsWith("/")) throw wrong("A slash at the end asks for a directory")
  return {
    ...order,
    follow: followFinalSymlink,
    ...(ifSize !== undefined && { ifSize: sizeOf(ifSize) }),
    ...(ifSingleLink !== undefined && { ifSingleLink }),
  }
}
