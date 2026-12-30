import { MODULE_TAG } from "./process.ts"
import { BLOCK_BYTES, MAX_TERMINALS } from "./layout.ts"
import { FileWatch as W, MAX_INOTIFY, MAX_WATCH_BLOCKS } from "./rows.ts"
/** Telling others about changes in the file store, for a kernel in which programs can watch files. */

/** What can happen to a file, with the bits that programs know from `inotify`. */
export enum Change {
  READ = 0x1,
  WRITTEN = 0x2,
  /** Its mode, its owner, its times or the number of its names. */
  ATTRIBUTES = 0x4,
  /** Closed by somebody who could write to it, or by somebody who could not. */
  CLOSED_WRITER = 0x8,
  CLOSED_READER = 0x10,
  OPENED = 0x20,
  MOVED_FROM = 0x40,
  MOVED_TO = 0x80,
  CREATED = 0x100,
  DELETED = 0x200,
  /** Nothing names or holds it any more. */
  GONE = 0x400,
  MOVED = 0x800,
}

/** Bits of a mask beside those of `Change`, as Linux has them. */
export enum Bit {
  OVERFLOW = 0x4000,
  IGNORED = 0x8000,
  ONLYDIR = 0x0100_0000,
  DONT_FOLLOW = 0x0200_0000,
  EXCL_UNLINK = 0x0400_0000,
  /** Not on Linux: the watch is for all that is below the directory too, and names are paths from there. */
  RECURSIVE = 0x0800_0000,
  MASK_CREATE = 0x1000_0000,
  MASK_ADD = 0x2000_0000,
  ISDIR = 0x4000_0000,
  /** Bit 31, as a signed word. */
  ONESHOT = 1 << 31,
}

export const ALL_CHANGES = 0xfff

export enum InotifyState {
  FREE = 0,
  DESCRIPTOR = 1,
  PAGE = 2,
}

/** `struct inotify_event`, in words. The name follows. */
export enum Event {
  Number = 0,
  Mask = 1,
  Pair = 2,
  NameBytes = 3,
  WORDS = 4,
}

export const EVENT_BYTES = Event.WORDS * 4

/** Names are filled up with zeros to a multiple of this, with one at least. */
export const NAME_UNIT = 16

/** An unread block says first which one follows and where its records end. */
export enum BlockHead {
  NEXT = 0,
  END = 1,
  WORDS = 2,
}

export const BLOCK_HEAD_BYTES = BlockHead.WORDS * 4

/** About 16,000 events with short names, as many as Linux keeps. */
export const MOST_BLOCKS = 8

export const LONGEST_PATH = 4096

export const ROWS_PER_BLOCK = BLOCK_BYTES / 4 / W.WORDS

export const MAX_FILE_WATCHES = MAX_WATCH_BLOCKS * ROWS_PER_BLOCK

export const EVENTS_TAG = MODULE_TAG + MAX_TERMINALS

export const ROWS_TAG = EVENTS_TAG + MAX_INOTIFY
