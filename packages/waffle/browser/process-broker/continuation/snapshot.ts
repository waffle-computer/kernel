import { walkArena, walkSparseArena, type ArenaWalk } from "../../../interrupt/arena-walk.js"
import type { RewindMap } from "../../../interrupt/rewind-map.js"
import { CapturedMemoryKind, type CapturedImage } from "../../worker/contracts.js"

export function walkOrdinarySnapshot(snapshot: CapturedImage, map: RewindMap): ArenaWalk {
  const captured = snapshot.memory
  if (!captured) throw new Error("continuation: missing ordinary snapshot memory")
  if (captured.kind === CapturedMemoryKind.SPARSE) {
    return walkSparseArena(captured, snapshot.arena, map)
  }
  if (captured.data.byteLength !== captured.totalBytes) {
    throw new Error("continuation: ordinary snapshot memory length mismatch")
  }
  return walkArena(new Uint8Array(captured.data, 0, captured.totalBytes), snapshot.arena, map)
}

/** Only the attempt's private copy enters the transfer list. The page can retry either encoding. */
export function wakeSnapshot(snapshot: CapturedImage): CapturedImage {
  const memory = snapshot.memory
  if (!memory) throw new Error("Sleep capture has no memory")
  const data = memory.data.slice(0)
  if (memory.kind === CapturedMemoryKind.DENSE) return { ...snapshot, memory: { ...memory, data } }
  return { ...snapshot, memory: { ...memory, data, indices: memory.indices.slice() } }
}
