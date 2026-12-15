import type { ProgramPackage } from "../../packages/waffle/programs/index.ts"

// Independent structural snapshot of the published `@waffle-os/base` export,
// without aliasing `ProgramPackage` directly. Adding a required field to
// `ProgramPackage` or `PackageProgram` breaks both the check below and the
// site examples until the published base package is updated.
interface PublishedBaseProgram {
  readonly path: string
  readonly aliases?: readonly string[]
  readonly argv0?: string
  readonly wasm: URL
}

interface PublishedBasePackage {
  readonly name: string
  readonly programs: readonly PublishedBaseProgram[]
  readonly packages?: readonly PublishedBasePackage[]
}

export declare const base: PublishedBasePackage

const _publishedBaseSatisfiesRuntime: ProgramPackage = base
void _publishedBaseSatisfiesRuntime
