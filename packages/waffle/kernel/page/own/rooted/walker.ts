/** A path on which the page works in a folder, in the core that the system has. What it may do there says `walk.ts`. */
import { type AskedPath, FactsText, type StoreStat } from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import { type End, type Start, Walk } from "./walk.ts"
import { WalkInRust } from "./walk-in-rust.ts"

export interface Walker {
  /** What the path names, when `isThere`. */
  readonly found: StoreStat
  readonly isThere: boolean
  /** The directory that has it, and its name in there. The name is empty when the path ends in the folder itself or in dots. */
  readonly directory: number
  readonly directoryIno: number
  readonly name: string
  /** The path itself has this name. Otherwise a link on the way says it. */
  readonly isOwnName: boolean
  /** A slash at the end asks for a directory. */
  readonly hasSlash: boolean
  /** Root, unless a link on the way can be a program's. Behind that, the page may do what a program may. */
  readonly user: number
  /** Whether the path goes up again after the name that is missing. */
  readonly goesUp: boolean
  /** The name for calls that need one: the directory itself is `.`. */
  readonly step: string
  /**
   * Follows `path` from the start of `from` on. Links on the way are followed in any case. Answers for whom the page acts
   * there, also when only the last name is missing. When there is no such name earlier, that is `ENOENT`, and `name` says
   * which.
   */
  to(from: Start, path: string, end: End): number
  /**
   * For whom the page may change or read the file that was found. A program can have given a file of the system this name,
   * with a hard link in a directory that it may change.
   */
  owner(): number
  /** For a change that root makes in the end: 0 when `user` could make it too, or an errno. */
  mayChangeNames(): number
  /** What the link says that was found. */
  target(): string | number
  /**
   * Has Rust follow the path once more and change what has the name, in one call. That does nothing and answers `EAGAIN` when it
   * finds something else than this did: another file, directory or name, or nothing. With `isUnchanged` also when anything about the
   * file has changed.
   */
  again(
    call: (path: string, asked: AskedPath) => number | undefined,
    isUnchanged?: boolean,
  ): number | undefined
}

/** One that also tells where a directory is. Rust has to be asked for that with the look itself. */
export interface PlaceWalker extends Walker {
  /** Where the directory is that was found, from the root of everything on. */
  place(): string | number
}

/** One that also tells of a directory whether there are volumes in it. Rust is asked for that with the look too, so it is of the same moment. */
export interface VolumeWalker extends Walker {
  /** Whether the directory that was found is the top of a mounted volume, or has one below it. */
  hasVolumes(): boolean
}

export const walkerOf = (files: PageFiles): Walker =>
  files.inRust ? new WalkInRust(files.inRust) : new Walk(files)
export const placeWalkerOf = (files: PageFiles): PlaceWalker =>
  files.inRust ? new WalkInRust(files.inRust, FactsText.PLACE) : new Walk(files)
export const volumeWalkerOf = (files: PageFiles): VolumeWalker =>
  files.inRust ? new WalkInRust(files.inRust, FactsText.VOLUMES) : new Walk(files)
