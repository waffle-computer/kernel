/** A file of which several parts are mapped, and the calls of its program that change the length. */
import { expect } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { CREATE } from "../disk-volume.ts"
import { Host, Mapped, PART } from "../mapping-resize/host.ts"
import { BUFFER } from "../program.ts"
import { resize } from "../programs.ts"
import { secondThread } from "../relatives.ts"
import { Homes } from "./homes.ts"

export const PATH = "/open/mapped"
/** What is in the file, what may be left behind its end, and what the program writes. */
export const [OLD, LEFT, NEW] = [37, 0xee, 91] as const
export const SIZE = 100
export const LONG = 20_000

/** Another Worker of the same program. */
const PEER = 3
export function toWrite({ program }: Homes, count: number): void {
  program.fill(NEW, count)
  program.list([BUFFER, count])
}
export const steps = ({ log }: Homes): number =>
  log.filter((name) => name === "mapping_resize").length

interface Given {
  readonly h?: Hand
  /** Gives the file so many bytes. Without it they are holes. */
  readonly fill?: (h: Hand, fd: number, size: number) => void
}
function holes(h: Hand, fd: number, size: number): void {
  expect(resize(h, fd, size)).toBe(0)
}
/** A file with the parts mapped that begin at these places. */
export function mappedAt(
  places: readonly number[],
  size: number,
  { h = new Hand(false), fill = holes }: Given = {},
) {
  const fd = h.open(PATH, CREATE)
  fill(h, fd, size)
  const mapped = new Mapped(h.world, fd)
  const parts = places.map((from) => mapped.map(from))
  for (const { bytes, from } of parts) {
    bytes.fill(LEFT)
    bytes.fill(OLD, 0, Math.min(Math.max(size - from, 0), PART))
  }
  const { core, caller, mappings: calls } = mapped.host
  const homes = new Homes(h, { core, caller, calls }, (part) => mapped.homes.get(part))
  const bytesAt = (from: number, end: number): Uint8Array<ArrayBuffer> => {
    const all = new Uint8Array(2 * PART)
    for (const part of parts) all.set(part.bytes, part.from)
    return all.slice(from, end)
  }
  const peer = mapped.peer(PEER)
  const busy = (part: number, action: Busy): void =>
    expect(peer.mappings.call("mapping_busy", peer.caller, part, action)).toBe(0)
  /** Another thread of the program changes the length. */
  const resizeBeside = (to: number): void => {
    const other = new Host(peer.core, secondThread(h).slot, mapped.homes)
    expect(other.resize(fd, to, Step.WHOLE)).toBe(0)
  }
  const { program } = homes
  const sizeNow = (): number => h.look(PATH).size
  return { h, fd, mapped, parts, homes, program, bytesAt, busy, resizeBeside, size: sizeNow }
}
export type Mappings = ReturnType<typeof mappedAt>
export const two = (size = SIZE): Mappings => mappedAt([0, PART], size)
export const one = (size = SIZE): Mappings => mappedAt([0], size)
/** Somebody uses all parts, each until the call has to wait for it. Answers for which ones it did. */
export function allInUse({ homes, parts, busy }: Mappings): readonly number[] {
  const waited: number[] = []
  for (const { part } of parts) busy(part, Busy.Take)
  homes.onWait = (part) => {
    waited.push(part)
    busy(part, Busy.Release)
  }
  return waited
}
