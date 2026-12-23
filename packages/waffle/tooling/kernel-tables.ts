/**
 * Writes down in Rust the numbers that it shares with TypeScript, see `kernel-numbers.ts`. The build of the core does it before
 * it compiles, and `--check` only looks whether the files are as they would be written.
 *
 * Both files also have a checksum of all these numbers. The page compares its own with that of the module when it starts it,
 * so a module from another build is refused.
 */
import { join } from "node:path"
import { NUMBERS, type Numbers, type RustType } from "./kernel-numbers.ts"

const REPOSITORY = join(import.meta.dir, "../../..")
const RUST = join(REPOSITORY, "lab/core-rust/kernel/src/layout.rs")
const TYPESCRIPT = join(REPOSITORY, "packages/waffle/kernel/tables-version.ts")
const MADE = "// Made by packages/waffle/tooling/kernel-tables.ts. Do not edit."
const LIMITS: Readonly<Record<RustType, readonly [number, number]>> = {
  i32: [-(2 ** 31), 2 ** 31 - 1],
  u32: [0, 2 ** 32 - 1],
}

/** `BucketNext` and `BUCKET_NEXT` both become `BUCKET_NEXT`. */
function rustName(name: string): string {
  if (!/[a-z]/.test(name)) return name
  return name.replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_").toUpperCase()
}
/** The numbers with a name. An enum has its names once more, by number. */
function namedNumbers({ name, values }: Numbers): readonly (readonly [string, number])[] {
  const named = Object.entries(values).filter(([key]) => !/^-?\d/.test(key))
  const wrong = named.find(([, value]) => typeof value !== "number")
  if (wrong) throw new Error(`${name}: ${wrong[0]} is no number`)
  if (named.length === 0) throw new Error(`${name} is empty`)
  return named as [string, number][]
}
function moduleOf(numbers: Numbers): string {
  const { name, type, scale } = numbers
  const [least, most] = LIMITS[type]
  const taken = new Set<string>()
  const lines = namedNumbers(numbers).map(([field, value]) => {
    const constant = rustName(field)
    const scaled = value * scale
    if (taken.has(constant)) throw new Error(`${name} has two numbers called ${constant}`)
    if (!Number.isInteger(scaled) || scaled < least || scaled > most)
      throw new Error(`${name}: ${constant} is ${scaled}, and that is no ${type}`)
    taken.add(constant)
    return `    pub const ${constant}: ${type} = ${scaled};`
  })
  return [`pub mod ${name} {`, ...lines, "}"].join("\n")
}

/** What each file says, by its path. */
export function kernelTables(numbers: readonly Numbers[] = NUMBERS): ReadonlyMap<string, string> {
  const modules = numbers.map(moduleOf).join("\n")
  const checksum = Bun.hash.crc32(modules) | 0
  const about = "Of all numbers that the core shares with TypeScript. The module has to say the same one."
  return new Map([
    [RUST, `${MADE}\n/// ${about}\npub const VERSION: i32 = ${checksum};\n${modules}\n`],
    [TYPESCRIPT, `${MADE}\n/** ${about} */\nexport const TABLES_VERSION = ${checksum}\n`],
  ])
}
export async function writeKernelTables(): Promise<void> {
  await Promise.all(Array.from(kernelTables(), ([path, text]) => Bun.write(path, text)))
}
/** The files that say something else than TypeScript does. */
export async function staleKernelTables(): Promise<readonly string[]> {
  const isFresh = await Promise.all(
    Array.from(kernelTables(), async ([path, text]) => (await Bun.file(path).text()) === text),
  )
  return Array.from(kernelTables().keys()).filter((_, i) => !isFresh[i])
}

async function main(): Promise<void> {
  if (process.argv[2] !== "--check") return writeKernelTables()
  const stale = await staleKernelTables()
  if (stale.length === 0) return
  console.error(
    `These numbers are not those of TypeScript any more:\n${stale.join("\n")}\nRun bun packages/waffle/tooling/kernel-tables.ts and build the core.`,
  )
  process.exit(1)
}
if (import.meta.main) await main()
