import { WasmJsKind } from "../memory/wasm-format.js"
import { recordModuleMemory } from "../memory/declarations.js"
import {
  checkLinkPlan,
  formatError,
  type CheckedMember,
  type CheckedPlan,
  type LinkMemberSource as MemberSource,
} from "./check.js"
import {
  snapshotImage,
  type MemberImage,
  type PlanImage,
  type SelfImage,
  type SharedLinkPlan,
} from "./image.js"
import { issueGroupPlan } from "./issuance.js"
import { invalid, type ModuleProfile } from "./metadata.js"
import { relayModule } from "./relay.js"

export type { SharedLinkPlan } from "./image.js"

/** Nobody prepares these parts, so each has to say that it looks for signals itself, and where. */
export interface LinkMemberSource extends MemberSource {
  readonly cooperative: true
  readonly checkpoint: { readonly module: string; readonly name: string }
}
export interface LinkPlanSource {
  readonly core: LinkMemberSource
  readonly libraries: readonly LinkMemberSource[]
  readonly reserve: string
}

const plans = new WeakMap<PreparedLinkPlan, PlanImage>()
const NO_SELF: SelfImage = { targets: [], targetSlots: [], relay: undefined }

export class PreparedLinkPlan {
  private constructor(
    readonly entryModule: WebAssembly.Module,
    readonly shared: SharedLinkPlan,
  ) {}
  /** Return the exact compiled core or library by source id, without executing it. */
  memberModule(id: string): WebAssembly.Module {
    const data = plans.get(this)
    if (!data) invalid("plan", "expected a local prepared plan, not a clone or manifest")
    if (data.core.id === id) return data.core.module
    const member = data.libraries.find((entry) => entry.id === id)
    if (!member) invalid(id, "unknown member id")
    return member.module
  }
  static async prepare(source: LinkPlanSource): Promise<PreparedLinkPlan> {
    const checked = checkLinkPlan(source)
    requireTrust(source.core, checked.core)
    for (const [index, member] of checked.libraries.entries())
      requireTrust(source.libraries[index]!, member)
    // Every rejection is observed as compilation starts. All byte reads end before this await.
    const members = [checked.core].concat(checked.libraries)
    const results = await Promise.allSettled(members.map(compileMember))
    const [core, ...libraries] = results.map((result, index) => {
      if (result.status === "rejected") return formatError(members[index]!.id, result.reason)
      return result.value
    })
    const { pie } = checked.core.profile
    if (pie) [core!].concat(libraries).forEach(requirePrivateMemory)
    const image = snapshotImage({
      core,
      libraries,
      reserve: checked.reserve,
      pie,
      relativeAddresses: relativeAddresses(checked),
    })
    const plan = Object.freeze(new PreparedLinkPlan(core!.module, image))
    plans.set(plan, image)
    if (image.pie)
      issueGroupPlan(image, core!.module, (await import("../group/state.js")).MemoryGroups)
    return plan
  }
  /** Synchronous receiving-side adoption. No parsing, hashing or compilation. */
  static adopt(shared: SharedLinkPlan): PreparedLinkPlan {
    const image = snapshotImage(shared)
    const plan = Object.freeze(new PreparedLinkPlan(image.core.module, image))
    plans.set(plan, image)
    return plan
  }
}
function requireTrust(member: LinkMemberSource, { id, profile }: CheckedMember): void {
  // Untyped runtime input: only the literal `true` grants cooperative trust.
  const cooperative: unknown = member.cooperative
  if (cooperative !== true) invalid(id, "explicit cooperative trust is required")
  const { module, name } = member.checkpoint
  if (profile.functionImports.some((entry) => entry.module === module && entry.name === name))
    return
  invalid(id, `checkpoint import ${module}.${name} is absent`)
}
function requirePrivateMemory({ id, module }: MemberImage): void {
  if (WebAssembly.Module.exports(module).some((entry) => entry.kind === WasmJsKind.Memory))
    invalid(id, "a memory group image cannot export the shared memory")
}
/** Exports of a PIE core that a library imports as addresses. */
function relativeAddresses({ core, libraries }: CheckedPlan): readonly string[] {
  const imported = new Set(
    libraries.flatMap(({ profile }) =>
      profile.globalImports
        .filter((entry) => entry.module === "GOT.mem")
        .map((entry) => entry.name),
    ),
  )
  return Array.from(core.profile.relativeExports).filter((name) => imported.has(name))
}

/** One relay slot per same-side definition, shared by every name bound to it. */
async function selfImage(profile: ModuleProfile, names: readonly string[]): Promise<SelfImage> {
  if (!names.length) return NO_SELF
  const targets: string[] = []
  const slotByFunction = new Map<number, number>()
  const targetSlots = new Map<string, number>()
  for (const name of names) {
    const index = profile.functions.get(name)!.index
    const slot = slotByFunction.get(index) ?? targets.push(name) - 1
    slotByFunction.set(index, slot)
    targetSlots.set(name, slot)
  }
  const signatures = targets.map((name) => profile.functions.get(name)!)
  return {
    targets,
    targetSlots: Array.from(targetSlots, ([name, slot]) => ({ name, slot })),
    relay: await WebAssembly.compile(relayModule(signatures)),
  }
}

async function compileMember(member: CheckedMember): Promise<MemberImage> {
  const { id, source, profile, initializeMemory, initialize, automaticRelocation } = member
  const module = await WebAssembly.compile(source)
  recordModuleMemory(module, member.declarations)
  return {
    id,
    module,
    layout: profile.memory,
    baseOffsets: profile.baseOffsets,
    initializeMemory,
    initialize,
    automaticRelocation,
    self: await selfImage(profile, member.selfBound),
  }
}

export const prepareLinkPlan = PreparedLinkPlan.prepare
export const adoptLinkPlan = PreparedLinkPlan.adopt
