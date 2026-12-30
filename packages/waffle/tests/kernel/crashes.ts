/**
 * Says where programs have crashed, from the dumps in the folder that it is given, and deletes them. In CI Linux writes one of each
 * browser that crashes. See `.github/actions/keep-dumps`.
 */
import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { crashOf } from "./runner/stacks.ts"

/** The first crash often brings the others with it. */
const MOST = 3

const folder = process.argv[2]!
// The names begin with the time.
const names = (await readdir(folder)).toSorted()
if (names.length === 0) console.log("No program has crashed.")
for (const [i, name] of names.entries()) {
  const dump = join(folder, name)
  console.log(`${name}: ${i < MOST ? await crashOf(dump) : "one more crash"}`)
  await rm(dump)
}
