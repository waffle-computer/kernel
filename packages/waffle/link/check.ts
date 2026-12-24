/** Whether a core and its libraries can be linked: what each one has to say about itself, and who provides what it imports. */
import { parseModuleMemory, type MemoryDeclaration } from "../memory/declarations.js"
import { growthFree } from "./code.js"
import {
  invalid,
  inspectProfile,
  isImportedBase,
  requireSignature,
  sameSignature,
  type FunctionExport,
  type GlobalImport,
  type ModuleProfile,
} from "./metadata.js"

export interface LinkMemberSource {
  readonly id: string
  readonly source: Uint8Array
  readonly cooperative: true
  readonly checkpoint: { readonly module: string; readonly name: string }
  /** Ordered memory and relocation stages, completed before the instance escapes. */
  readonly initializeMemory: readonly string[]
  /** Ordered constructor and registration stages, run by initialize(). */
  readonly initialize: readonly string[]
}
export interface LinkPlanSource {
  readonly core: LinkMemberSource
  readonly libraries: readonly LinkMemberSource[]
  readonly reserve: string
}
interface OwnedMember extends LinkMemberSource {
  readonly source: Uint8Array<ArrayBuffer>
}
export interface CheckedMember extends Omit<OwnedMember, "cooperative" | "checkpoint"> {
  readonly profile: ModuleProfile
  readonly declarations: readonly MemoryDeclaration[]
  /** The relocations are no declared stage, and come before those. */
  readonly automaticRelocation: boolean
  /** What it imports and provides itself, because the core doesn't. */
  readonly selfBound: readonly string[]
}
export interface CheckedPlan {
  readonly core: CheckedMember
  readonly libraries: readonly CheckedMember[]
  readonly reserve: string
}

/** Reads every member and compiles none. Throws an `ExecutableFormatError` that names the member and the reason. */
export function checkLinkPlan(source: LinkPlanSource): CheckedPlan {
  const { core: owned, libraries: others, reserve } = snapshotPlan(source)
  const ids = [owned].concat(others).map((member) => member.id)
  if (new Set(ids).size !== ids.length) invalid("plan", "duplicate member id")
  const core = validateMember(owned, false)
  const libraries = others.map((member) => validateMember(member, true))
  if (core.profile.pie) [core].concat(libraries).forEach(requireGrowthFree)
  requireSignature(core.profile, core.id, "_start", [], [])
  requireSignature(core.profile, core.id, reserve, [0x7f, 0x7f], [0x7f])
  return {
    core,
    libraries: libraries.map((member) => ({ ...member, selfBound: selfBoundOf(core, member) })),
    reserve,
  }
}
function requireGrowthFree({ id, source }: CheckedMember): void {
  if (growthFree(source, id)) return
  invalid(id, "a memory group image cannot use memory.grow; grow through group_grow")
}

/**
 * wasm-ld imports a shared library's visible definitions so they stay preemptible: the same
 * member exports the definition under the import's name. A core export of that name that is not
 * a function is a conflict, and a same-side export must be a definition, not a re-exported import.
 */
function sameSideFunction(
  member: CheckedMember,
  core: ModuleProfile,
  namespace: string,
  name: string,
): FunctionExport | undefined {
  if (core.globalExports.has(name))
    invalid(member.id, `core export ${namespace}.${name} must be a function`)
  const local = member.profile.functions.get(name)
  if (local && !local.defined)
    invalid(
      member.id,
      `${namespace}.${name} same-side export re-exports an import, not a definition`,
    )
  return local
}

function requireCoreGlobal(core: ModuleProfile, member: string, entry: GlobalImport): void {
  const mutable = entry.module !== "GOT.mem" && entry.mutable
  // A PIE core imports its stack pointer; a side shares that same imported global.
  const provider =
    core.globalExports.get(entry.name) ??
    (core.pie && entry.module === "env"
      ? core.globalImports.find((global) => global.module === "env" && global.name === entry.name)
      : undefined)
  if (provider?.value === entry.value && provider.mutable === mutable) return
  invalid(
    member,
    `${entry.module}.${entry.name} requires a core ${mutable ? "mutable" : "immutable"} i32 global export`,
  )
}

/** Core preempts; otherwise only a defined same-member export of the exact type binds. */
function selfBoundOf(core: CheckedMember, member: CheckedMember): readonly string[] {
  const selfBound: string[] = []
  for (const entry of member.profile.functionImports) {
    if (entry.module !== "env") continue
    const coreProvider = core.profile.functions.get(entry.name)
    if (coreProvider && !sameSignature(coreProvider, entry))
      invalid(member.id, `env.${entry.name} has an incompatible core function signature`)
    if (coreProvider) continue
    const provider = sameSideFunction(member, core.profile, "env", entry.name)
    if (!provider)
      invalid(
        member.id,
        `unresolved ${entry.binding === "weak" ? "weak direct" : "required"} function env.${entry.name}`,
      )
    if (!sameSignature(provider, entry))
      invalid(member.id, `env.${entry.name} has an incompatible same-side function signature`)
    selfBound.push(entry.name)
  }
  for (const entry of member.profile.globalImports) {
    if (entry.module === "GOT.func" || isImportedBase(entry.module, entry.name)) continue
    requireCoreGlobal(core.profile, member.id, entry)
  }
  for (const entry of member.profile.globalImports) {
    if (entry.module !== "GOT.func" || core.profile.functions.has(entry.name)) continue
    if (!sameSideFunction(member, core.profile, "GOT.func", entry.name))
      invalid(member.id, `GOT.func.${entry.name} requires a core or same-side function export`)
    selfBound.push(entry.name)
  }
  return selfBound
}

function snapshotPlan(source: LinkPlanSource): {
  core: OwnedMember
  libraries: OwnedMember[]
  reserve: string
} {
  return {
    core: snapshot(source.core),
    libraries: Array.from(source.libraries, snapshot),
    reserve: source.reserve,
  }
}

function snapshot(member: LinkMemberSource): OwnedMember {
  if (!(member.source instanceof Uint8Array)) invalid(member.id, "source must be exact bytes")
  // Untyped runtime input: only the literal `true` grants cooperative trust.
  const cooperative: unknown = member.cooperative
  if (cooperative !== true) invalid(member.id, "explicit cooperative trust is required")
  return {
    id: member.id,
    source:
      member.source.buffer instanceof ArrayBuffer
        ? new Uint8Array(member.source.buffer, member.source.byteOffset, member.source.byteLength)
        : new Uint8Array(member.source),
    cooperative: true,
    checkpoint: { module: member.checkpoint.module, name: member.checkpoint.name },
    initializeMemory: copyStageNames(member, "initializeMemory"),
    initialize: copyStageNames(member, "initialize"),
  }
}

export const RELOCATION = "__wasm_apply_data_relocs"

function copyStageNames(
  member: LinkMemberSource,
  field: "initializeMemory" | "initialize",
): readonly string[] {
  const stages = member[field]
  if (!Array.isArray(stages)) invalid(member.id, `${field} must list export names`)
  const names = Array.from(stages)
  if (!names.every((name) => typeof name === "string"))
    invalid(member.id, `${field} must list export names`)
  return names
}

function validateStages(member: LinkMemberSource, profile: ModuleProfile, side: boolean): boolean {
  const scheduled = new Set<number>()
  const entry = profile.functions.get("_start")
  const relocation = profile.functions.get(RELOCATION)
  const memoryStages = member.initializeMemory
  const allStages = memoryStages.concat(member.initialize)
  for (const name of allStages) {
    requireSignature(profile, member.id, name, [], [])
    const fn = profile.functions.get(name)!
    if (fn.index === entry?.index)
      invalid(member.id, `initializer ${name} is owned by command entry`)
    if (scheduled.has(fn.index)) invalid(member.id, `duplicate initializer ${name}`)
    scheduled.add(fn.index)
    if (fn.index === relocation?.index && !memoryStages.some((stage) => stage === name))
      invalid(member.id, `relocation ${name} must be a memory stage`)
  }
  // Its start function runs before the relocation and all stages.
  const isFilledByStage = profile.passiveData && profile.start === undefined
  if (isFilledByStage && !memoryStages.length)
    invalid(member.id, "passive data requires declared memory stages")
  const listedRelocation = Boolean(
    relocation &&
    memoryStages.some((name) => profile.functions.get(name)?.index === relocation.index),
  )
  const firstStage = memoryStages[0]
  if (
    isFilledByStage &&
    relocation &&
    firstStage !== undefined &&
    profile.functions.get(firstStage)?.index === relocation.index
  )
    invalid(member.id, "relocation cannot precede passive memory initialization")
  if (relocation && !listedRelocation && (isFilledByStage || profile.pie))
    invalid(member.id, `${RELOCATION} must be a declared memory stage`)
  return Boolean(relocation && side && !listedRelocation)
}

export function formatError(id: string, error: unknown): never {
  if (error instanceof WebAssembly.CompileError) invalid(id, error.message)
  throw error
}

function requireCheckpoint({ id, checkpoint }: OwnedMember, profile: ModuleProfile): void {
  const { module, name } = checkpoint
  if (profile.functionImports.some((entry) => entry.module === module && entry.name === name))
    return
  invalid(id, `checkpoint import ${module}.${name} is absent`)
}

function validateMember(member: OwnedMember, side: boolean): CheckedMember {
  const profile = inspectProfile(member.source, member.id, side)
  const automaticRelocation = validateStages(member, profile, side)
  if (profile.functions.has(RELOCATION)) requireSignature(profile, member.id, RELOCATION, [], [])
  requireCheckpoint(member, profile)
  const { id, source, initializeMemory, initialize } = member
  try {
    return {
      id,
      source,
      initializeMemory,
      initialize,
      profile,
      automaticRelocation,
      declarations: parseModuleMemory(source),
      selfBound: [],
    }
  } catch (error) {
    return formatError(member.id, error)
  }
}
