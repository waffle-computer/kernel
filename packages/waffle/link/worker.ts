import {
  instantiateLinkPlan,
  adoptLinkPlan,
  type SharedLinkPlan,
  type LinkCalls,
  type LinkedGroup,
} from "./plan.js"

/** What the Worker of a linked program gives the hooks while it starts. */
export interface LinkedWorkerContext {
  readonly request: { readonly linkPlan: SharedLinkPlan }
  readonly wasi: LinkCalls
  checkActive(): void
  enterGuest?(): void
  bindMemory(memory: WebAssembly.Memory): void
}
export interface LinkedWorkerHooks {
  instantiate(imports: WebAssembly.Imports, context: LinkedWorkerContext): WebAssembly.Instance
  initialize(context: Pick<LinkedWorkerContext, "checkActive">): void
  beforeFinish(): void
}

/** For the Worker that starts a linked program. Its own `beforeFinish` must call ours. */
export function linkedWorkerHooks(): LinkedWorkerHooks {
  let group: LinkedGroup | undefined
  let finished = false
  return {
    instantiate(imports, context) {
      context.checkActive()
      if (finished || group) throw new Error("link executor already used")
      const plan = adoptLinkPlan(context.request.linkPlan)
      const linked = instantiateLinkPlan(plan, {
        wasi: context.wasi,
        coreImports: imports,
        checkActive: context.checkActive,
        enterGuest: context.enterGuest,
        bindMemory: context.bindMemory,
      })
      try {
        context.checkActive()
        if (finished) throw new Error("link executor finished during linking")
        group = linked
        return linked.entry
      } catch (error) {
        linked.dispose()
        throw error
      }
    },
    initialize(context) {
      context.checkActive()
      if (!group || finished) throw new Error("link group is unavailable")
      group.initialize()
    },
    beforeFinish() {
      finished = true
      const owned = group
      group = undefined
      owned?.dispose()
    },
  }
}
