/** What callers may ask for when they read, write or remove a file. Everything is checked and copied before the call waits. */
import type {
  DurableWriteReceipt,
  ReadFileOptions,
  WriteFileOptions,
} from "../../../../vfs/runtime-bridge.ts"
import type { RemoveCondition } from "../../../../browser/shared-fs-state.ts"
import { DurableWriteError } from "../../../../vfs/runtime-bridge.ts"
import { absolute } from "../../own/files/paths.ts"

const Most = { FILE_MODE: 0o777, MODE: 0o7777 } as const
const encoder = new TextEncoder()

export interface WriteOrder {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly isDurable: boolean
  readonly exclusive: boolean
  readonly mode?: number
  readonly ifContent?: Uint8Array<ArrayBuffer>
}

const isNatural = (value: number, most = Infinity): boolean =>
  Number.isInteger(value) && value >= 0 && value <= most

export function writeOrder(content: Uint8Array | string, options: WriteFileOptions): WriteOrder {
  if (typeof options !== "object" || options === null || Array.isArray(options))
    throw new TypeError("writeFile options must be an object")
  const { mode, ifContent } = options
  const exclusive = options.exclusive === true
  if (ifContent !== undefined && !(ifContent instanceof Uint8Array))
    throw new TypeError("writeFile ifContent must be a Uint8Array")
  if (ifContent && exclusive)
    throw new TypeError("writeFile ifContent cannot be combined with exclusive")
  if (ifContent && mode !== undefined)
    throw new TypeError("writeFile ifContent cannot be combined with mode")
  checkFileMode(mode)
  return {
    bytes: typeof content === "string" ? encoder.encode(content) : new Uint8Array(content),
    isDurable: options.durable === true,
    exclusive,
    ...(mode !== undefined && { mode }),
    ...(ifContent && { ifContent: new Uint8Array(ifContent) }),
  }
}
function checkFileMode(mode: number | undefined): void {
  if (mode === undefined) return
  const wanted = "writeFile mode must be an integer between 0 and 0o777"
  if (typeof mode !== "number") throw new TypeError(`${wanted}, got ${typeof mode}`)
  if (!isNatural(mode, Most.FILE_MODE)) throw new RangeError(`${wanted}, got ${mode}`)
}
export function checkMode(mode: number): void {
  if (!isNatural(mode, Most.MODE))
    throw new RangeError(`chmod mode must be an integer between 0 and 0o7777, got ${mode}`)
}
export function checkLimit({ maxBytes }: ReadFileOptions): void {
  if (maxBytes !== undefined && !isNatural(maxBytes))
    throw new RangeError(`maxBytes must be a non-negative integer, got ${maxBytes}`)
}
/** The contents that a file must have to be removed, if that was asked for. */
export function removeOrder(
  condition: RemoveCondition | undefined,
): Uint8Array<ArrayBuffer> | undefined {
  const expected = condition?.ifContent
  if (expected === undefined) return undefined
  if (!(expected instanceof Uint8Array))
    throw new TypeError("remove condition ifContent must be a Uint8Array")
  return new Uint8Array(expected)
}

/** Whatever goes wrong with `write`, the error says which file is not safe on the disk. */
export async function durably(
  path: string,
  write: () => Promise<void>,
): Promise<DurableWriteReceipt> {
  const name = absolute(path)
  try {
    await write()
  } catch (cause) {
    const words = cause instanceof Error ? cause.message : String(cause)
    throw new DurableWriteError(name, words, { cause })
  }
  return { path: name, durable: true }
}
