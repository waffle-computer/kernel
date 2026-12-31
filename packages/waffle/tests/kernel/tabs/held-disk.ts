/** A disk Worker over a file in memory. A test holds it each time before it says that the file is closed. */
import { sleep } from "../../../kernel/tables/sleep.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { EndingFile } from "../../store/ending-file.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { mounted } from "../../store/mounted.ts"
import { valueOf } from "../../store/one-value.ts"
import { coreFile } from "../core/files.ts"
import { chooseCore } from "../core/version.ts"
import { diskSide } from "../disk-side.ts"
import { DISK, memoryOf, type Tables } from "./two-threads.ts"

/** What both threads say to each other while neither gets messages. */
export enum Sign {
  /** So often the disk Worker has come to where it is held, and so often it could go on. */
  HELD,
  LET_ON,
  /** The value of `DISK_WAKE` whose end it sleeps for. */
  SLEEPS_AT,
  /** How often it has told something, and what that was, see `NOTHING_REFUSED`. */
  TOLD,
  REFUSAL,
  /** How often that was a change that would be lost, although the disk has refused nothing. It may have been saved since. */
  WARNED,
  /** What was in the file `seeks` on the disk when this one was held last, or a negative errno. */
  FOUND,
  COUNT,
}
export const newSigns = (): Int32Array =>
  new Int32Array(new SharedArrayBuffer(Sign.COUNT * Int32Array.BYTES_PER_ELEMENT))
/** Only for a disk Worker that is held, or this one is lost. */
export function letOn(signs: Int32Array): void {
  Atomics.add(signs, Sign.LET_ON, 1)
  Atomics.notify(signs, Sign.LET_ON)
}
/** In place of `undefined`. */
export const NOTHING_REFUSED = -1
/** What it says of a change that nobody saves while the file is away. */
const UNSAVED = 0
export interface HeldVolume {
  readonly volume: Tables
  readonly signs: Int32Array
  /** A file with one number in it, see `Sign.FOUND`. */
  readonly seeks?: string
  /** Somebody else gets the volume as soon as it is free, and keeps it. */
  readonly isTaken?: boolean
}
const SIZES = { inodes: 64, pages: 64 }
/** As somebody finds it who opens the volume after a crash. */
function valueIn(file: MemoryFile, path: string): number {
  const found = file.crashed(() => false)
  return valueOf(mounted(found, SIZES).store, path)
}
const givenUp = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))

async function serve({ volume, signs, seeks, isTaken }: HeldVolume): Promise<void> {
  await chooseCore(process.env.LAB_CORE, coreFile)
  const { at } = volume
  const memory = memoryOf(volume)
  const w = new Int32Array(memory).subarray(at.base)
  const file = new EndingFile(new MemoryFile())
  const side = diskSide(memory, at)
  const disk = side.wakes(openVolume(memory, at, file, undefined, undefined, side.make))
  // All names in memory, because nobody serves the page's thread in the middle of a call.
  disk.loader.names(ROOT_INO)
  postMessage("mounted")
  await runDisk({
    w,
    at,
    owner: DISK,
    disk,
    file,
    sleep: (wake, limitMs) => {
      Atomics.store(signs, Sign.SLEEPS_AT, wake)
      sleep(w, Head.DISK_WAKE, wake, limitMs)
    },
    takeLock: async (signal) => {
      if (isTaken) await givenUp(signal)
    },
    giveLockBack: async () => {
      if (seeks) Atomics.store(signs, Sign.FOUND, valueIn(file.memory, seeks))
      const seen = Atomics.load(signs, Sign.LET_ON)
      Atomics.add(signs, Sign.HELD, 1)
      Atomics.wait(signs, Sign.LET_ON, seen)
    },
    onUnsaved: (refusal = NOTHING_REFUSED) => {
      Atomics.store(signs, Sign.REFUSAL, refusal)
      if (refusal === UNSAVED) Atomics.add(signs, Sign.WARNED, 1)
      Atomics.add(signs, Sign.TOLD, 1)
    },
  })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<HeldVolume>) => void serve(data))
