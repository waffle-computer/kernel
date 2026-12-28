/** One look of the page at a file, see `facts.ts`. */
import { HAS_SOURCE } from "../core-ts/files/src/shared/layout.ts"
import { Errno, FileType, newStat, type Stat, Time } from "../core-ts/files/src/store.ts"
import { AREA } from "./area.ts"
import type { RustCore } from "./core.ts"
import { FACTS, FactsHave, FactsText } from "./facts.ts"
import { Answer } from "./shared-numbers.ts"
import { areaOf } from "./tables.ts"

/** What the module offers for this. */
interface Looker {
  facts_of(caller: number, bytes: number, wants: number): number
  facts_of_open(caller: number, fd: number, wants: number): number
}
/** All of it is of one moment. */
export interface Facts {
  /**
   * Nothing when nothing has the name. `row` is the one of this file only while somebody has it open. A terminal says whose it is, but
   * has the number of its node here, which is another one than programs see.
   */
  readonly stat: Stat | undefined
  /** The file is a program of the system, and nobody has written to it. */
  readonly isOfImage: boolean
  /** The row of the directory that has the name or could have it, and its number. An open file has none here, so both are 0. */
  readonly directory: number
  readonly directoryIno: number
  /** Empty when the path ends in a directory without a name, as with dots. */
  readonly name: string
  /** Where the path has this name. A name that a link says is nowhere in it. */
  readonly nameAt: number | undefined
  /** A slash at the end asks for a directory. */
  readonly hasSlash: boolean
  /** An earlier name than the last one is missing. */
  readonly isShort: boolean
  /** The page can still bring names into the directory. */
  readonly canComeLater: boolean
  /** The directory is the top of a mounted volume, or there is one below it. Only a look with `FactsText.VOLUMES` tells. */
  readonly hasVolumes: boolean
  /** For whom the page acts at the name, and for whom it may change the file. */
  readonly user: number
  readonly owner: number
  /** 0 when that user could give the name away, or a negative errno. */
  readonly mayChangeName: number
  /** What `Head.MOVED` was. */
  readonly moved: number
  /** Where a link leads, or the path that was asked for. */
  readonly text: string
}

/** Where the bits are in the word that `stat` answers for the mode. */
const Shown = { PERMISSIONS: 0xffff, TYPE_SHIFT: 16, TYPE: 0xff } as const
/** The words of `FACTS.FOUND`. */
const At = {
  INO: 0,
  MODE: 1,
  UID: 2,
  GID: 3,
  LINKS: 4,
  DEVICE_OR_PAGES: 5,
  SIZE: 6,
  TIMES: 8,
} as const
const WORD_BYTES = 4

class Look {
  private readonly area: Uint8Array
  private readonly words: Int32Array
  private readonly view: DataView
  constructor(core: RustCore) {
    this.area = areaOf(core.modules, core.around.at, core.worker)
    const { buffer, byteOffset } = this.area
    this.words = new Int32Array(buffer, byteOffset + AREA.ASIDE, FACTS.WORDS)
    this.view = new DataView(buffer, byteOffset + AREA.ASIDE, FACTS.WORDS * WORD_BYTES)
  }
  private word(at: number): number {
    return this.words[at]!
  }
  private has(bit: number): boolean {
    return (this.word(FACTS.HAVE) & bit) !== 0
  }
  /** As everywhere in the store, each byte is one character. */
  private textAt(at: number, bytes: number): string {
    return String.fromCharCode(...this.area.subarray(at, at + bytes))
  }
  private stat(): Stat | undefined {
    const row = this.word(FACTS.ROW)
    if (row === 0) return undefined
    const mode = this.word(At.MODE)
    const stat = newStat()
    stat.ino = this.word(At.INO)
    stat.row = row
    stat.volume = this.word(FACTS.VOLUME)
    stat.type = (mode >>> Shown.TYPE_SHIFT) & Shown.TYPE
    stat.mode = mode & Shown.PERMISSIONS
    stat.uid = this.word(At.UID)
    stat.gid = this.word(At.GID)
    stat.nlink = this.word(At.LINKS)
    stat.size = Number(this.view.getBigInt64(At.SIZE * WORD_BYTES, true))
    if (stat.type === FileType.CHAR) stat.aux = this.word(At.DEVICE_OR_PAGES)
    stat.times.set(this.words.subarray(At.TIMES, At.TIMES + Time.CONTENTS))
    stat.times.set(this.words.subarray(FACTS.CONTENTS, FACTS.CONTENTS + 2), Time.CONTENTS)
    if (this.has(FactsHave.SOURCE)) {
      stat.aux = HAS_SOURCE
      stat.source.set(this.words.subarray(FACTS.SOURCE, FACTS.NAME))
    }
    return stat
  }
  /** Whether it tells anything after this answer. */
  tellsAfter(answer: number): boolean {
    return answer === Answer.DONE || (answer === -Errno.NOENT && this.has(FactsHave.SHORT))
  }
  facts(): Facts {
    const bytes = this.word(FACTS.NAME_BYTES)
    const keptBy = this.word(FACTS.KEPT_BY)
    return {
      stat: this.stat(),
      isOfImage: this.has(FactsHave.OF_IMAGE),
      directory: this.word(FACTS.DIRECTORY),
      directoryIno: this.word(FACTS.PARENT),
      name: this.textAt(AREA.ASIDE + FACTS.NAME * WORD_BYTES, bytes),
      nameAt: this.has(FactsHave.OWN_NAME) ? this.word(FACTS.NAME_AT) : undefined,
      hasSlash: this.has(FactsHave.SLASH),
      isShort: this.has(FactsHave.SHORT),
      canComeLater: this.has(FactsHave.NAMES_COME),
      hasVolumes: this.has(FactsHave.VOLUMES),
      user: this.word(FACTS.USER),
      owner: this.word(FACTS.OWNER),
      mayChangeName: keptBy === 0 ? 0 : -keptBy,
      moved: this.word(FACTS.MOVED),
      text: this.textAt(AREA.STAGE, this.word(FACTS.TEXT_BYTES)),
    }
  }
}

/**
 * What is at a path, which begins at the directory that the page has said beside this call and is followed by the bits of `PathHow`
 * there. An empty one is that directory. A number is a negative errno or one of `Answer`. It throws `LockTaken` on the page when
 * somebody else has the lock.
 */
export function factsAt(
  core: RustCore,
  caller: number,
  path: string,
  wants: FactsText = FactsText.LINK,
): Facts | number {
  if (path.length > AREA.LONGEST_PATH) return -Errno.NAMETOOLONG
  return look(core, (looker) => {
    // Another call may have been made while this one waited.
    for (let i = 0; i < path.length; i++) core.stage[i] = path.charCodeAt(i)
    return looker.facts_of(caller, path.length, wants)
  })
}
/** The same about a file that this process has open. It has no name here. One of `/proc` has nothing but a path, and otherwise `EXDEV`. */
export function factsOfOpen(
  core: RustCore,
  caller: number,
  fd: number,
  wants: FactsText = FactsText.LINK,
): Facts | number {
  return look(core, (looker) => looker.facts_of_open(caller, fd, wants))
}
function look(core: RustCore, call: (looker: Looker) => number): Facts | number {
  const looker = core.kernel as unknown as Looker
  return core.whole(() => {
    for (;;) {
      const answer = call(looker)
      if (answer === Answer.BUSY) {
        core.around.awaitLock()
        continue
      }
      const look = new Look(core)
      return look.tellsAfter(answer) ? look.facts() : answer
    }
  })
}
