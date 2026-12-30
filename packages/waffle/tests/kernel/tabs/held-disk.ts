/** A disk Worker over a file in memory. A test holds it each time before it says that the file is closed. */
import { sleep } from "../../../kernel/tables/sleep.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { EndingFile } from "../../store/ending-file.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { coreFile } from "../core/files.ts"
import { chooseCore } from "../core/version.ts"
import { DISK, type Tables } from "./two-threads.ts"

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
  COUNT,
}
/** In place of `undefined`. */
export const NOTHING_REFUSED = -1
export interface HeldVolume extends Tables {
  readonly signs: Int32Array
}

async function serve({ signs, ...volume }: HeldVolume): Promise<void> {
  await chooseCore(process.env.LAB_CORE, coreFile)
  const { tables, at } = volume
  const w = new Int32Array(tables.buffer).subarray(at.base)
  const file = new EndingFile(new MemoryFile())
  const disk = openVolume(tables.buffer as unknown as SharedArrayBuffer, at, DISK, file)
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
    takeLock: async () => {},
    giveLockBack: async () => {
      const seen = Atomics.load(signs, Sign.LET_ON)
      Atomics.add(signs, Sign.HELD, 1)
      Atomics.wait(signs, Sign.LET_ON, seen)
    },
    onUnsaved: (refusal = NOTHING_REFUSED) => {
      Atomics.store(signs, Sign.REFUSAL, refusal)
      Atomics.add(signs, Sign.TOLD, 1)
    },
  })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<HeldVolume>) => void serve(data))
