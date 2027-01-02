/** What a package is, before anybody installs it. */
import type { PackageProgram, ProgramCatalog, ProgramPackage } from "../../types/programs.ts"

/** Two copies of this code, such as one in a package's own bundle, have to agree on it. */
const IDENTITY = Symbol.for("waffle.programPackage.identity")

/** Tells a package from another one with the same name. All that were picked from one package share it. */
export function identityOf(pkg: ProgramPackage): object {
  const identity = (pkg as { readonly [IDENTITY]?: unknown })[IDENTITY]
  return typeof identity === "object" && identity !== null ? identity : pkg
}
export const bareName = (path: string): string => path.slice(path.lastIndexOf("/") + 1)
export const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/"
type Names = Pick<PackageProgram, "path" | "aliases">
export const pathsOf = ({ path, aliases = [] }: Names): readonly string[] =>
  [path].concat(aliases)
/** A program goes by its path, by an alias, and by its file's name. */
export const isCalled = (program: Names, name: string): boolean =>
  bareName(program.path) === name || pathsOf(program).includes(name)

/** A part of a package is a package too. It keeps the identity, and what `dispose` releases. */
export function definePackage<Package extends ProgramPackage>(
  definition: Package,
): Package & ProgramCatalog<Package["programs"]> {
  const identity = identityOf(definition)
  const find = (name: string): PackageProgram => {
    const program = definition.programs.find((each) => isCalled(each, name))
    if (!program) throw new TypeError(`Unknown program ${name} in ${definition.name}`)
    return program
  }
  const pick = (...names: string[]): ProgramPackage => {
    const programs = Array.from(new Set(names.map(find)))
    return { ...definition, [IDENTITY]: identity, programs }
  }
  return Object.freeze({ ...definition, [IDENTITY]: identity, pick })
}
