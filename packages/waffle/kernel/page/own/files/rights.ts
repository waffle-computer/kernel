/**
 * For whom the page changes something. A program can put a link where the page works, and it can lead to what belongs to the
 * system. So the page is root only at the place that a path says word for word. Behind a link it may do what a program may. The core
 * keeps to that, see `ActsAs`.
 */
import type { FileFacts } from "../../../core.ts"

export const ROOT = 0

export const isSameFile = (one: FileFacts, other: FileFacts): boolean =>
  one.volume === other.volume && one.ino === other.ino
