import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { RIGHT_READ, RIGHT_WRITE } from "../../../../kernel/abi/wire.ts"
import { Pages } from "../../../../kernel/shared-memory/calls.ts"
import { CREATE } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { BUFFER } from "../program.ts"
import { resize } from "../programs.ts"
import { HomeOfFile } from "./homes.ts"

/** How long the mapped part is. */
export const PART = 65536
/** What is in the mapped part, and what the program writes. */
export const [HOME, NEW] = [37, 91] as const
export const OTHER_PATH = "/open/other"
export const BOTH = RIGHT_READ | RIGHT_WRITE

/** A file so long whose part from `offset` on is mapped. What is around that is in pages. */
export function mapped(size: number, offset = 0, h = new Hand(false)): HomeOfFile {
  const fd = h.open(PATH, CREATE)
  if (resize(h, fd, size) !== 0) throw new Error("no file")
  return mappedAt(h, fd, size, offset)
}
/** The same for a file that is there. */
export function mappedAt(h: Hand, fd: number, size: number, offset = 0): HomeOfFile {
  const file = new File(h, fd, PART, offset)
  file.run(Pages.Load)
  file.home.fill(HOME, 0, Math.min(size - offset, PART))
  return new HomeOfFile(file)
}
export const sizeOf = ({ file: { h } }: HomeOfFile): number => h.look(PATH).size
export const filled = (count: number, byte: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(count).fill(byte)
/** Where the first byte is that isn't this one, or -1. */
export const firstOther = (bytes: Uint8Array, byte: number): number =>
  bytes.findIndex((one) => one !== byte)
export function toWrite({ program }: HomeOfFile, count: number, byte: number = NEW): void {
  program.fill(byte, count)
  program.list([BUFFER, count])
}
export function toRead({ program }: HomeOfFile, count: number): void {
  program.fill(0xcc, count)
  program.list([BUFFER, count])
}
