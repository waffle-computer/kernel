/**
 * Writes down in Rust the numbers that it shares with TypeScript, see `kernel-numbers.ts`. The build of the core does it before
 * it compiles, and `--check` only looks whether the files are as they would be written.
 *
 * The check also finds a number that Rust has by hand although the list has it, by its name and value.
 *
 * The limits that the C library reports go into a header in the same way, and the library copies that.
 *
 * Rust and the page also have a checksum of all these numbers, and of what lanes need. The page compares its own with that of the module
 * and of each Worker when it starts them, so one from another build is refused.
 */
import { join, relative } from "node:path"
import { Glob } from "bun"
import { MAX_STRING, MAX_STRINGS } from "../kernel/abi/exec-request.ts"
import { WINDOW_BYTES, WINDOW_START } from "../kernel/lane/layout.ts"
import { BEHIND_LANES, NUMBERS, type Numbers, PLACES, RustType } from "./kernel-numbers.ts"

const REPOSITORY = join(import.meta.dir, "../../..")
const CRATES = join(REPOSITORY, "crates/kernel")
/** Where the Rust is. */
export const RUST = join(CRATES, "abi/src/layout.rs")
const TYPESCRIPT = join(REPOSITORY, "packages/waffle/kernel/tables-version.ts")
/** Only the page says what is broken, so this is a file of its own. */
const PLACE_NAMES = join(REPOSITORY, "packages/waffle/kernel/page/own/broken-places.ts")
/** For the C library, which copies it. */
export const LIMITS = join(REPOSITORY, "packages/waffle/kernel/abi/generated/waffle_limits.h")
const MADE = "// Made by packages/waffle/tooling/kernel-tables.ts. Do not edit."
const RANGES: Readonly<Record<RustType, readonly [number, number]>> = {
  i32: [-(2 ** 31), 2 ** 31 - 1],
  u32: [0, 2 ** 32 - 1],
  enum: [-(2 ** 31), 2 ** 31 - 1],
}

/** `BucketNext` and `BUCKET_NEXT` both become `BUCKET_NEXT`. */
function rustName(name: string): string {
  if (!/[a-z]/.test(name)) return name
  return name.replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_").toUpperCase()
}
/** `PIPE_READ` becomes `PipeRead`. */
function variantName(name: string): string {
  if (/[a-z]/.test(name)) return name
  return name.toLowerCase().replace(/(?:^|_)([a-z])/g, (_, first: string) => first.toUpperCase())
}
function nameIn(numbers: Numbers, field: string): string {
  if (numbers.hasNamesOfC) return field
  return numbers.type === RustType.ENUM ? variantName(field) : rustName(field)
}
/** The numbers with a name. An enum has its names once more, by number. */
function namedNumbers({ name, values }: Numbers): readonly (readonly [string, number])[] {
  const named = Object.entries(values).filter(([key]) => !/^-?\d/.test(key))
  const wrong = named.find(([, value]) => typeof value !== "number")
  if (wrong) throw new Error(`${name}: ${wrong[0]} is no number`)
  if (named.length === 0) throw new Error(`${name} is empty`)
  return named as [string, number][]
}
/**
 * Two changes can each take the same free word of a row, and nothing else tells: they merge, and both languages agree. The
 * names of a shared word have to be on its list, all of them and no others.
 */
function refuseSharedWords(numbers: Numbers): void {
  const { name, shared } = numbers
  if (!shared) return
  const allowed = shared.map((names) => names.toSorted().join(" and "))
  const byWord = Map.groupBy(namedNumbers(numbers), ([, word]) => word)
  const found = Array.from(byWord, ([word, all]) => ({ word, names: all.map(([field]) => field) }))
    .filter(({ names }) => names.length > 1)
    .map(({ word, names }) => ({ word, names: names.toSorted().join(" and ") }))
  const wrong = found.find(({ names }) => !allowed.includes(names))
  if (wrong) throw new Error(`${name}: ${wrong.names} are both word ${wrong.word}`)
  const old = allowed.find((names) => !found.some((one) => one.names === names))
  if (old) throw new Error(`${name}: ${old} are not one word any more`)
}
function moduleOf(numbers: Numbers): string {
  const { name, type, scale } = numbers
  const [least, most] = RANGES[type]
  const isEnum = type === RustType.ENUM
  refuseSharedWords(numbers)
  const taken = new Set<string>()
  const lines = namedNumbers(numbers).map(([field, value]) => {
    const constant = nameIn(numbers, field)
    const scaled = value * scale
    if (taken.has(constant)) throw new Error(`${name} has two numbers called ${constant}`)
    if (!Number.isInteger(scaled) || scaled < least || scaled > most)
      throw new Error(`${name}: ${constant} is ${scaled}, and that is no ${type}`)
    taken.add(constant)
    return isEnum
      ? `    ${constant} = ${scaled},`
      : `    pub const ${constant}: ${type} = ${scaled};`
  })
  if (isEnum) return [`crate::numbered! { ${name}`, ...lines, "}"].join("\n")
  return [`pub mod ${name} {`, ...lines, "}"].join("\n")
}

/** `EntryWithoutChild` becomes "entry without child". */
const wordsOf = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`).trim()
function placeNames(): string {
  const lines = Object.entries(PLACES).map(([name, number]) => `  ${number}: "${wordsOf(name)}",`)
  const about = "What the core has found to be broken, by the number of `ground::Place`."
  const type = "Readonly<Record<number, string>>"
  return `/** ${about} */\nexport const BROKEN_PLACES: ${type} = {\n${lines.join("\n")}\n}\n`
}

/** No file that is compiled for the kernel needs these, so they don't count for the checksum. */
function limitsHeader(): string {
  return `/* Made by packages/waffle/tooling/kernel-tables.ts. Do not edit. */
#ifndef WAFFLE_LIMITS_H
#define WAFFLE_LIMITS_H

/*
 * What the kernel takes when a program starts another one with a record of docs/host-abi.md, as the C library does for
 * execve and posix_spawn. More is E2BIG.
 *
 * A program with a JavaScript adapter can hand over less. Its whole request has to fit into ${WINDOW_BYTES - WINDOW_START} bytes: the record, both
 * lists with their null pointers, the path, the strings and all that posix_spawn adds. Each of them begins at a multiple of
 * eight.
 */

/*
 * The most bytes of the arguments and the environment together. Each string counts with its NUL and with four bytes for
 * its pointer. The path of the program and the null pointers that end the two lists don't count.
 */
#define WAFFLE_ARG_MAX ${MAX_STRINGS}

/* The most bytes of one of these strings with its NUL, without its pointer. */
#define WAFFLE_ARG_STRING_MAX ${MAX_STRING}

#endif
`
}

/** What each file says, by its path. */
export function kernelTables(
  numbers: readonly Numbers[] = NUMBERS,
  behindLanes: readonly unknown[] = BEHIND_LANES,
): ReadonlyMap<string, string> {
  const modules = numbers.map(moduleOf).join("\n")
  const checksum = Bun.hash.crc32(modules + JSON.stringify(behindLanes)) | 0
  const about =
    "Of all that the page, its Workers and the core have to agree about. Each of them has to say the same one."
  return new Map([
    [RUST, `${MADE}\n/// ${about}\npub const VERSION: i32 = ${checksum};\n${modules}\n`],
    [TYPESCRIPT, `${MADE}\n/** ${about} */\nexport const TABLES_VERSION = ${checksum}\n`],
    [PLACE_NAMES, `${MADE}\n${placeNames()}`],
    [LIMITS, limitsHeader()],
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

/** `const NAME: i32 = -0x1_0000;`, but not one that is worked out from others. */
const BY_HAND = /\bconst ([A-Z][A-Z\d_]*): [iu](?:32|64) = (-?)(\d\w*);/g
/** `NO_HANG` is `NOHANG`. */
const plain = (name: string): string => name.replaceAll("_", "")
/** The constants of the list that this Rust file writes down once more. */
export function writtenTwice(
  rust: string,
  numbers: readonly Numbers[] = NUMBERS,
): readonly string[] {
  const known = numbers.flatMap((all) =>
    namedNumbers(all).map(([field, value]) => {
      const name = rustName(field)
      return { short: plain(name), value: value * all.scale, path: `${all.name}::${name}` }
    }),
  )
  return Array.from(rust.matchAll(BY_HAND)).flatMap(([, name = "", sign = "", digits = ""]) => {
    const value = Number(digits.replaceAll("_", "")) * (sign ? -1 : 1)
    const same = known.filter((one) => one.short === plain(name) && one.value === value)
    return same.length > 0 ? [`${name} is ${same.map(({ path }) => path).join(" or ")}`] : []
  })
}
async function writtenTwiceInCrates(): Promise<readonly string[]> {
  const paths = await Array.fromAsync(
    new Glob("*/src/**/*.rs").scan({ cwd: CRATES, absolute: true }),
  )
  const found = await Promise.all(
    paths
      .filter((path) => path !== RUST)
      .toSorted()
      .map(async (path) =>
        writtenTwice(await Bun.file(path).text()).map(
          (line) => `${relative(REPOSITORY, path)}: ${line}`,
        ),
      ),
  )
  return found.flat()
}

async function main(): Promise<void> {
  if (process.argv[2] !== "--check") return writeKernelTables()
  const stale = await staleKernelTables()
  if (stale.length > 0)
    console.error(
      `These numbers are not those of TypeScript any more:\n${stale.join("\n")}\nRun bun packages/waffle/tooling/kernel-tables.ts and build the core.`,
    )
  const twice = await writtenTwiceInCrates()
  if (twice.length > 0)
    console.error(`These numbers are written by hand, but layout.rs has them:\n${twice.join("\n")}`)
  if (stale.length + twice.length > 0) process.exit(1)
}
if (import.meta.main) await main()
