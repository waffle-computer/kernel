import { notDone } from "../../kernel/core/host-calls.ts"

/** For a call that finds out that the module does not do this. */
export const undone = (name: string) => (): never => {
  throw notDone(name)
}

/** A host action must finish on the selected core. An errno is truthy too. */
export function completed(reply: boolean | void, what: string): void {
  if (reply !== true) throw new Error(`the host did not ${what}`)
}

/** The core that this owner has. A fixture without one fails here. */
export function selectedCore<Core>({ core }: { readonly core?: Core | undefined }): Core {
  if (core) return core
  throw new Error("missing test core")
}
