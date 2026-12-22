import { parsePreparedReceipt, type PreparedReceipt } from "../interrupt/prepared.js"
import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import type { ContinuationHost } from "./continuation-fork-cases.js"

export const CONTINUATION_MANIFEST = "continuation.json"
export const CONTINUATION_GUEST = "continuation-fork"
export const assetName = (index: number) => `continuation-${index}.wasm`

export interface ContinuationAsset {
  readonly name: string
  readonly receipt?: PreparedReceipt
  /** The native transcript a differential guest must print. */
  readonly transcript?: string
}

export async function loadContinuationHost(
  workers: ContinuationHost["workers"],
  read: (file: string) => Promise<Uint8Array<ArrayBuffer>>,
): Promise<ContinuationHost> {
  const manifest: ContinuationAsset[] = JSON.parse(
    new TextDecoder().decode(await read(CONTINUATION_MANIFEST)),
  )
  const raw: Record<string, Uint8Array<ArrayBuffer>> = {}
  const fixtures: Record<string, WafflifyResult> = {}
  const transcripts: Record<string, string> = {}
  for (const [index, { name, receipt, transcript }] of manifest.entries()) {
    const bytes = await read(assetName(index))
    if (!WebAssembly.validate(bytes)) throw new Error(`Malformed fixture: ${name}`)
    if (transcript !== undefined) transcripts[name] = transcript
    if (receipt === undefined) raw[name] = bytes
    else fixtures[name] = { bytes, receipt: parsePreparedReceipt(receipt) }
  }
  const guest = fixtures[CONTINUATION_GUEST]
  if (!guest) throw new Error("Missing prepared continuation command")
  return { workers, raw, source: guest.bytes, prepared: guest.receipt, fixtures, transcripts }
}
