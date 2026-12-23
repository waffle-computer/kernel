/** bun size.ts [COMMIT...]: bytes of the disk Worker and of a program's store, minified and compressed, as they are now and at each commit. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $ } from "bun"

const GZIP_LEVEL = 9
/** What only the page needs of the disk. */
const PAGE_ENTRY = `export { watchDisk, watchSite } from "./src/shared/disk-watch.ts"; export { fileState, letGo, takeBack } from "./src/shared/disk-hold.ts"`
async function measure(from: string, entry: string): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(from, entry)], target: "browser", format: "esm", minify: true })
  if (!built.success) return "not there"
  const bytes = new Uint8Array(await built.outputs[0]!.arrayBuffer())
  return `${bytes.length} (gzip ${Bun.gzipSync(bytes, { level: GZIP_LEVEL }).length})`
}
async function report(name: string, lab: string): Promise<void> {
  await Bun.write(join(lab, "files/page-entry.ts"), PAGE_ENTRY)
  const rows = { "disk Worker": "combined/disk-worker.ts", "its loop and store alone": "files/src/bench/lab-disk-worker.ts", "a program's store": "files/src/shared/shared-store.ts", "the page's part": "files/page-entry.ts" }
  for (const [what, entry] of Object.entries(rows)) console.log(name, "|", what, "|", await measure(lab, entry).catch(() => "not there"))
}

const root = (await $`git rev-parse --show-toplevel`.text()).trim()
for (const commit of process.argv.slice(2).concat("HEAD")) {
  const scratch = await mkdtemp(join(tmpdir(), "disk-size-"))
  try {
    await $`git -C ${root} archive ${commit} lab packages/waffle | tar -x -C ${scratch}`.quiet()
    await report(commit.slice(0, 9), join(scratch, "lab"))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
