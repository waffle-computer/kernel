/**
 * Makes `bash` as a package has it: packed, with its copies for `fork` in two files, and with the module that the program
 * build generates for its receipt. A function that `$(...)` needs is only in the second file. Argument: a folder for all.
 */
import { join } from "node:path"
import { programBytesIdentity } from "../../../../../tools/program-derivation.ts"
import { programCopySuffixes } from "../../../../../tools/program-pack.ts"
import { preparedReference } from "../../../../../tools/program-preparation.ts"
import { type PreparedReceipt, WAFFLIFY_REVISION } from "../../../core/wasi/prepared-receipt.ts"
import { RECEIPTS } from "../hosts/programs.ts"
import { APART, FOR_SUBSTITUTION, type ForkList, packed } from "../packed.ts"
import { FORK_LISTS, releasedPrograms } from "./places.ts"

const PROGRAM = "bash"
/** Not like the one that the system has. */
const NAME = "shell"

const [out] = process.argv.slice(2) as [string]
const released = await releasedPrograms()
const source = await Bun.file(join(released, `${PROGRAM}.wasm`)).bytes()
const list = (await Bun.file(join(FORK_LISTS, `${PROGRAM}.json`)).json()) as ForkList
const functions = list.functions.filter((one) => one !== FOR_SUBSTITUTION[PROGRAM])
const { bytes, copies } = await packed(NAME, source, { ...APART, list: { ...list, functions } })

const { sha256 } = programBytesIdentity(source)
const receipts = (await Bun.file(join(released, RECEIPTS)).json()) as readonly PreparedReceipt[]
const receipt = receipts.find(({ output }) => output.sha256 === sha256)!
/** The released programs can be older than the tool. This one is as today's build makes it. */
const revision = WAFFLIFY_REVISION
const suffixes = programCopySuffixes.slice(0, copies.length)
const reference = preparedReference(
  NAME,
  { ...receipt, revision, output: programBytesIdentity(bytes) },
  suffixes,
)
await Promise.all([
  Bun.write(join(out, `${NAME}.wasm`), bytes),
  // A page can't read types.
  Bun.write(
    join(out, `${NAME}-prepared.js`),
    new Bun.Transpiler({ loader: "ts" }).transformSync(reference),
  ),
  ...copies.map((module, file) => Bun.write(join(out, NAME + suffixes[file]!), module)),
])
process.exit(0)
