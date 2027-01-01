/** A directory on the disk whose names leave memory, and which gets a table of them. For `disk-away.ts`. */
import { Leaving } from "../../../kernel/core/shared-numbers.ts"
import {
  AWAY_COOKIE,
  AWAY_EMPTY,
  AWAY_PLACES,
  AWAY_WORDS,
  DentryField as D,
  fileAt,
  Head,
  InodeField as I,
  PAGE_WORDS,
} from "../../../kernel/tables/store.ts"
import { tableOf } from "../audit/away.ts"
import { checkDisk } from "../audit/disk.ts"
import { linesOf } from "./beside-disk.ts"
import { CREATE, lines, Volume } from "./disk-volume.ts"
import type { Findings } from "./findings.ts"
import { mkdir } from "./programs.ts"

export const ABOVE = "/above"
export const DIRECTORY = `${ABOVE}/large`

const LETTERS = "abcdefghijklmnopqrstuvwxyz"
/** A name of so many bytes, and another one for each length. */
export const nameOf = (bytes: number): string =>
  Array.from({ length: bytes }, (_, i) => LETTERS[(i * 7 + bytes) % LETTERS.length]).join("")

/** A saved directory with so many empty files. */
export class Folder {
  readonly volume: Volume
  readonly row: number
  readonly file: number
  /** Whatever is in the volume when all of it is in memory. */
  readonly before: readonly string[]
  constructor(
    readonly f: Findings,
    count: number,
    nameAt: (i: number) => string = String,
  ) {
    this.volume = new Volume()
    const { h, disk } = this.volume
    mkdir(h, ABOVE)
    mkdir(h, DIRECTORY)
    for (let i = 0; i < count; i++) h.world.five.close(h.open(`${DIRECTORY}/${nameAt(i)}`, CREATE))
    f.equal("the save before", disk.commit(), 0)
    this.row = h.look(DIRECTORY).ino
    this.file = fileAt(this.w, this.volume.at, this.row)
    this.before = this.lines
  }
  get w(): Int32Array {
    return this.volume.h.world.store
  }
  get lines(): string[] {
    return linesOf(this.volume.h.world.files, this.volume.disk)
  }
  get free(): number {
    return this.w[Head.PAGES_LEFT]!
  }
  word(field: I): number {
    return this.w[this.volume.at.inode + this.row * I.WORDS + field]!
  }
  set(field: I, value: number): void {
    this.w[this.volume.at.inode + this.row * I.WORDS + field] = value
  }
  /** Hash and cookie of the names that are in memory. */
  get names(): ReadonlyMap<number, number> {
    const { dentry } = this.volume.at
    const names = new Map<number, number>()
    for (let row = this.word(I.FIRST); row !== 0; row = this.w[dentry + row * D.WORDS + D.NEXT]!)
      names.set(
        this.w[dentry + row * D.WORDS + D.COOKIE]!,
        this.w[dentry + row * D.WORDS + D.HASH]!,
      )
    return names
  }
  get table(): ReturnType<typeof tableOf> {
    return tableOf({ w: this.w, at: this.volume.at }, this.row)
  }
  /** Where the words begin of each place of its table that has a name. */
  get places(): number[] {
    return this.table!.pages.flatMap((page) => {
      const first = this.volume.at.page + page * PAGE_WORDS
      const places = Array.from({ length: AWAY_PLACES }, (_, i) => first + i * AWAY_WORDS)
      return places.filter((place) => this.w[place + AWAY_COOKIE]! > AWAY_EMPTY)
    })
  }
  /** All pages leave memory that are saved. One that was used gets a second chance. */
  letPagesGo(): void {
    const { core, at } = this.volume
    for (let time = 0; time < 2; time++) core.letPagesGo(0, at.pages, at.pages)
  }
  /** All of them leave memory. */
  letNamesGo(): void {
    const { leaving } = this.volume.core.letNamesGo(this.row, this.file, 0)
    this.f.equal("the names", leaving, Leaving.Gone)
  }
  /** The names of the directory above. */
  letAboveGo(): number {
    const row = this.volume.h.look(ABOVE).ino
    return this.volume.core.letNamesGo(row, fileAt(this.w, this.volume.at, row), 0).leaving
  }
  letTableGo(): number {
    return this.volume.core.letAwayGo(this.row, this.file)
  }
  find(hash: number): string {
    return shownCookies(this.volume.core.findAway(this.row, this.file, hash))
  }
  make(): void {
    this.f.equal("a table", this.volume.away.make(this.row), 0)
  }
  /** A table that has room for so many names, as if the directory had them. */
  makeFor(names: number): number {
    const count = this.word(I.COUNT)
    this.set(I.COUNT, names)
    const errno = this.volume.away.make(this.row)
    this.set(I.COUNT, count)
    return errno
  }
  /** Memory, tables and disk agree. */
  isRight(what: string): void {
    this.f.isWhole(this.volume.h)
    const wrong = checkDisk(this.volume.h.world.files, this.volume.disk)
    this.f.equal(`${what}: the disk`, lines(wrong), "")
  }
}
export const shownCookies = (cookies: Iterable<number>): string =>
  Array.from(cookies)
    .toSorted((a, b) => a - b)
    .join(" ")
