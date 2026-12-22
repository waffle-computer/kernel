/**
 * bun flush-places.ts DIRECTORY [ROUNDS]: how long `fdatasync` takes after writing to a place of a file that was never
 * used, that lies past the end, or that held something before. Chromium does the same calls for a flush on Linux.
 */
import { closeSync, fdatasyncSync, ftruncateSync, openSync, rmSync, writeSync } from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { summary } from "./src/bench/stats.ts"

const MIB = 1 << 20
const LOOP = 32 * MIB
const [directory = ".", roundsText = "60"] = process.argv.slice(2)
const rounds = Number(roundsText)
const SIZES = [64 << 10, 1600 << 10]
const Place = { AT_THE_END: "past the end", HOLE: "in a hole", USED: "over old contents" } as const
type Place = (typeof Place)[keyof typeof Place]

/** Bytes that no file system can press together much more than source code. */
const source = new Uint8Array(4 * MIB)
for (let i = 0, x = 1; i < source.length; i++) {
  x = (Math.imul(x, 69069) + 1) >>> 0
  source[i] = 97 + ((x >>> 24) & 15)
}

const files = new Map<string, { fd: number; path: string; next: number; took: number[] }>()
for (const place of Object.values(Place)) for (const size of SIZES) {
  const path = join(directory, `flush-places-${process.pid}-${files.size}`)
  const fd = openSync(path, "w+")
  if (place === Place.HOLE) ftruncateSync(fd, rounds * size + MIB)
  for (let at = 0; place === Place.USED && at < LOOP; at += MIB) writeSync(fd, source, 0, MIB, at)
  fdatasyncSync(fd)
  files.set(`${size >> 10} KiB ${place}`, { fd, path, next: 0, took: [] })
}
try {
  for (let i = 0; i < rounds; i++) for (const [name, file] of files) {
    const size = Number(name.split(" ")[0]) << 10
    const isLoop = name.endsWith(Place.USED)
    if (isLoop && file.next + size > LOOP) file.next = 0
    const started = performance.now()
    writeSync(file.fd, source, (i * 4096) % (2 * MIB), size, file.next)
    fdatasyncSync(file.fd)
    file.took.push(performance.now() - started)
    file.next += size
  }
  for (const [name, { took }] of files) console.log(JSON.stringify({ name, ms: summary(took) }))
  console.log(JSON.stringify({ load: loadavg() }))
} finally {
  for (const { fd, path } of files.values()) {
    closeSync(fd)
    rmSync(path, { force: true })
  }
}
