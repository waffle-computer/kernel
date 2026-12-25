/** Finds the cases of `tests/programs`: `AREA/*cases.ts`, and `AREA/NAME.c` with `NAME.expected` beside it. */
import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { type Case, type ScriptCase, Shell } from "../../programs/case.ts"
import { programsOf } from "../hosts/machine.ts"
import { type Guest, isThreaded } from "./guests.ts"
import { PROGRAM_CASES } from "./places.ts"

export interface FoundCase {
  /** `AREA/NAME`, and the shell behind it when it isn't `dash`. */
  readonly name: string
  readonly area: string
  readonly shell: Shell
  readonly each: Case
  readonly needsThreads: boolean
}

/** `NAME.WHAT.library.c` is a library of the program `NAME`. */
const LIBRARY = ".library.c"

const areas = (): string[] =>
  readdirSync(PROGRAM_CASES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
const filesOf = (area: string, ending: string): string[] =>
  readdirSync(join(PROGRAM_CASES, area))
    .filter((name) => name.endsWith(ending))
    .toSorted()
    .map((name) => join(PROGRAM_CASES, area, name))

const programFiles = (area: string): string[] =>
  filesOf(area, ".c").filter((source) => !source.endsWith(LIBRARY))

/** The C programs in the areas of these cases. Each is a command there, with the name of its file. */
export function cPrograms(cases: readonly FoundCase[]): Guest[] {
  return Array.from(new Set(cases.map(({ area }) => area))).flatMap((area) => {
    const libraries = filesOf(area, LIBRARY)
    return programFiles(area).map((source) => {
      const name = basename(source, ".c")
      const own = libraries.filter((library) => basename(library).startsWith(`${name}.`))
      const program = { name: `${area}.${name}`, path: `${programsOf(area)}/${name}`, source }
      return own.length > 0 ? { ...program, libraries: own } : program
    })
  })
}
/** Only the folders that can have a wanted case are read, so a broken file elsewhere does no harm. */
const mayHave = (area: string, word: string): boolean =>
  !word.includes("/") || area.endsWith(word.slice(0, word.indexOf("/")))

/** All cases, or those with one of these words in their names. */
export async function findCases(wanted: readonly string[]): Promise<FoundCase[]> {
  const found: FoundCase[] = []
  for (const area of areas()) {
    if (wanted.length > 0 && !wanted.some((word) => mayHave(area, word))) continue
    const threaded = threadedPrograms(area)
    for (const each of await casesOf(area)) found.push(...inShells(area, each, threaded))
  }
  const names = new Set<string>()
  for (const { name } of found) {
    if (names.has(name)) throw new Error(`two cases are called ${name}`)
    names.add(name)
  }
  return found.filter(
    ({ name }) => wanted.length === 0 || wanted.some((word) => name.includes(word)),
  )
}
async function casesOf(area: string): Promise<Case[]> {
  const written: Case[] = []
  for (const file of filesOf(area, "cases.ts"))
    written.push(...((await import(file)) as { default: readonly Case[] }).default)
  return written.concat(filesOf(area, ".expected").map(programCase))
}
function programCase(path: string): ScriptCase {
  const name = basename(path, ".expected")
  return { name, script: name, out: readFileSync(path, "utf8") }
}
/** Where a command begins in a script, also behind a variable that is set only for it. */
const BEGIN = String.raw`(?:^|[;|&({\n]|(?:!|\b(?:do|then|else|if|elif|while|until))\s)\s*(?:\w+=[^\s$]*\s+)*`
/** Commands that start the program whose name follows, and their options. `watch` is one of `tests/programs/signals`. */
const STARTERS = String.raw`(?:(?:command|exec|env|watch)\s+(?:-\w+\s+)*)*`
/** Finds where a command starts one of these programs. An argument with the name of a program is none. */
export const startsOneOf = (programs: readonly string[]): RegExp =>
  new RegExp(String.raw`${BEGIN}${STARTERS}(?:[\w./-]*/)?(?:${programs.join("|")})(?![\w./-])`)
/** Finds the programs with threads that a script starts, or nothing in a folder that has none. */
function threadedPrograms(area: string): RegExp | undefined {
  const names = programFiles(area)
    .filter((source) => isThreaded(readFileSync(source, "utf8")))
    .map((source) => basename(source, ".c"))
  return names.length > 0 ? startsOneOf(names) : undefined
}
function inShells(area: string, each: Case, threaded: RegExp | undefined): FoundCase[] {
  const command = "script" in each ? each.script : (each.argv ?? []).join(" ")
  const needsThreads = each.threads ?? threaded?.test(command) ?? false
  const shells = "script" in each ? (each.shells ?? [Shell.Dash]) : [Shell.Dash]
  return shells.map((shell) => {
    const more = shell === Shell.Dash ? "" : ` (${shell})`
    return { name: `${area}/${each.name}${more}`, area, shell, each, needsThreads }
  })
}
