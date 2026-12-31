/** What the rows of the store say of a file that somebody has open. */
import { HandleField as H } from "../../../kernel/core.ts"
import { Head, InodeField as I } from "../../../../kernel/tables/store.ts"
import { AT } from "../tables.ts"

const FREE = 0
export const inodeWord = (row: number, field: I): number =>
  AT.base + AT.inode + row * I.WORDS + field

function inodesInHandles(words: Int32Array): readonly number[] {
  const count = words[AT.base + Head.HANDLE_HIGH]!
  return Array.from({ length: count }, (_, handle) => handle)
    .map((handle) => words[AT.base + AT.handle + handle * H.WORDS + H.INODE]!)
    .filter((row) => row !== FREE)
}
/**
 * Every file that is open is a file, and nobody is in the middle of a change of any. The audit of all tables passes over a row
 * that is free, so it doesn't see that somebody still has that one open.
 */
export function wrongInodesIn(memory: SharedArrayBuffer): readonly string[] {
  const words = new Int32Array(memory)
  const word = (row: number, field: I): number => words[inodeWord(row, field)]!
  const rows = Array.from({ length: words[AT.base + Head.INODE_HIGH]! }, (_, row) => row)
  const isFree = (row: number): boolean => word(row, I.MODE) === FREE
  return inodesInHandles(words)
    .filter(isFree)
    .map((row) => `inode ${row} is free, and somebody has it open`)
    .concat(
      rows
        .filter((row) => isFree(row) && word(row, I.OPENS) !== 0)
        .map((row) => `inode ${row} is free, and counts ${word(row, I.OPENS)} that have it open`),
      rows
        .filter((row) => !isFree(row) && word(row, I.SEQ) % 2 !== 0)
        .map((row) => `inode ${row} is still being changed`),
    )
}
