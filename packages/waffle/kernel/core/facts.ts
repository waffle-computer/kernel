/**
 * What the page learns about a file in one look, see `facts.rs` of the core. It decides by that what to do, and the call that
 * changes something looks whether all is still so.
 *
 * The numbers here are for Rust too, see `tooling/kernel-numbers.ts`.
 */

import { Time } from "../tables/files.ts"

/** What stat returns in three pairs of words and four 64-bit values. */
const TIMES = 8
export const FOUND = {
  FILE: 0,
  MODE: 1,
  UID: 2,
  GID: 3,
  LINKS: 4,
  DEVICE_OR_PAGES: 5,
  SIZE: 6,
  ACCESSED: TIMES + Time.ACCESSED,
  MODIFIED: TIMES + Time.MODIFIED,
  CHANGED: TIMES + Time.CHANGED,
  WORDS: TIMES + Time.CONTENTS,
} as const

/** Where the core puts it, in words from `AREA.ASIDE` on. */
export const FACTS = {
  /** What `stat` says, in the order in which the core has it. */
  FOUND: 0,
  /** When the contents changed last, eight bytes. No other change of a volume has the same time. */
  CONTENTS: FOUND.WORDS,
  VOLUME: 16,
  /** Its row, or 0 when nothing has the name. It stays the one of this file only while somebody has that open. */
  ROW: 17,
  /** Bits of `FactsHave`. */
  HAVE: 18,
  /** The row of the directory that the name is in, and the number of that file. */
  DIRECTORY: 19,
  PARENT: 20,
  /** For whom the page acts at the name: root, or the programs' user. And the same for the file, which can have more names. */
  USER: 21,
  OWNER: 22,
  /** Why that user may not change the name, or 0. */
  KEPT_BY: 23,
  /** `Head.MOVED` at that moment. */
  MOVED: 24,
  /** How long the name is, and where it begins in the path that the page has asked for, when that has it. */
  NAME_BYTES: 25,
  NAME_AT: 26,
  /** How long the text is that is on the stage: where a link leads, or the path of a directory. */
  TEXT_BYTES: 27,
  /** What stands for the bytes of a file that are elsewhere, eight words. */
  SOURCE: 28,
  /** The name, with room for the longest one. */
  NAME: 36,
  WORDS: 100,
} as const

/** What else is so, a bit each. */
export const FactsHave = {
  /** The file is a program of the system, and nobody has written to it. */
  OF_IMAGE: 1,
  /** Its bytes are elsewhere, and `SOURCE` stands for them. */
  SOURCE: 2,
  /** A slash behind the name asks for a directory. */
  SLASH: 4,
  /** The path itself has the name. Otherwise a link on the way says it. */
  OWN_NAME: 8,
  /** The name is not the last one of the path, and nothing has it. The answer is `ENOENT` then. */
  SHORT: 16,
  /** The page can still bring names into the directory. Of a file that it says nothing about, this may be one. */
  NAMES_COME: 32,
  /** The directory that is found is the top of a mounted volume, or there is one below it. Only with `FactsText.VOLUMES`. */
  VOLUMES: 64,
} as const

/** What the page wants to have as the text. */
export const FactsText = {
  /** Where a link leads, when a link is found. */
  LINK: 0,
  /** The path of the directory that is found, or else of the one that the name is in, from the root of everything on. */
  PATH: 1,
  /** The path of the directory that is found. For anything else as `LINK`. */
  PLACE: 2,
  /** As `LINK`, and of a directory whether there are volumes in it, see `FactsHave.VOLUMES`. */
  VOLUMES: 3,
} as const
export type FactsText = (typeof FactsText)[keyof typeof FactsText]
