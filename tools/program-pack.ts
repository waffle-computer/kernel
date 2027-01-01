// What a page would do before a program's first start and its first fork, done by the build. The
// functions that a forked process goes on in come as files beside the program.
import assert from "node:assert/strict"
import {
  programBytesIdentity,
  type ProgramIdentity,
  type ProgramPreparation,
} from "./program-derivation.ts"
import {
  preparedModuleSuffix,
  preparedReference,
  type WafflifyProcessOperation,
} from "./program-preparation.ts"
import { definitionNames } from "./program-symbols.ts"

/** How the names of the files of copies end: the usual ones or all, and the rest. */
export const programCopySuffixes = [".fork.wasm", ".fork-rest.wasm"] as const

export interface ProgramPackOptions {
  /** The name of the program's file, without `.wasm`. */
  readonly id: string
  /**
   * The functions that are on the stack when the program usually forks, by name. A page then loads
   * only their copies at the first fork, and the others when a fork needs one. A missing name costs
   * that second request and nothing else. Without a list all copies are in one file.
   */
  readonly usualForks?: readonly string[] | undefined
  /** Up to this size all copies are inside the program, and there are no files. 128 KiB when omitted. */
  readonly insideBytes?: number
}

/** A file of copies, as the derivation records it. */
export interface ProgramCopies extends ProgramIdentity {
  readonly suffix: (typeof programCopySuffixes)[number]
}

/** `wafflify process`, and then the packing. The receipt names the packed bytes. */
export interface PackedProgramOperation extends WafflifyProcessOperation {
  readonly packed: {
    /** The prepared program that was packed. */
    readonly program: ProgramIdentity
    readonly copies: readonly ProgramCopies[]
    /** Names in `usualForks` that no function of this program has. */
    readonly unknownForks: readonly string[]
  }
}

/** The runtime's own code for packing, which also reads what this writes. */
export interface PackingRuntime {
  readonly pack: (
    program: Uint8Array<ArrayBuffer>,
    copy: CopyMaker,
    options: Pick<ProgramPackOptions, "id" | "insideBytes"> & {
      /** The SHA-256 of some bytes, as text. */
      readonly hash: (bytes: Uint8Array) => string
      readonly usual?: readonly number[]
    },
  ) => {
    readonly bytes: Uint8Array<ArrayBuffer>
    readonly copies: readonly Uint8Array<ArrayBuffer>[]
    readonly isInside: boolean
  }
  readonly copy: CopyMaker
  /** The functions that can be on the stack in a fork, by their index in the prepared program, and whether each needs a copy. */
  readonly forkable: (
    program: Uint8Array,
  ) => readonly { readonly index: number; readonly isCopied: boolean }[]
}
type CopyMaker = (
  program: Uint8Array<ArrayBuffer>,
  functions: readonly number[],
  others: boolean,
) => Uint8Array

/** The names of a prepared program's functions, by their index there. Several can have the same. */
export function preparedNames(
  named: Uint8Array,
  functions: WafflifyProcessOperation["receipt"]["functions"],
): ReadonlyMap<number, string> {
  const { importedFunctions, names } = definitionNames(named)
  const found = new Map<number, string>()
  for (const [output, source, count] of functions)
    for (let at = 0; at < count; at++) {
      const name = names[source + at - importedFunctions]
      if (name) found.set(output + at, name)
    }
  return found
}

/** Wraps the preparation of a program, so that `stageProgram` publishes it packed. */
export function packedPreparation(
  { pack, copy, forkable }: PackingRuntime,
  preparation: ProgramPreparation<WafflifyProcessOperation>,
  { usualForks = [], ...options }: ProgramPackOptions,
): ProgramPreparation<PackedProgramOperation> {
  /** The functions in the list, by their place among those that can be on the stack in a fork. */
  function usualIn(program: Uint8Array, named: Uint8Array, { receipt }: WafflifyProcessOperation) {
    const names = preparedNames(named, receipt.functions)
    const known = new Set(names.values())
    const wanted = new Set(usualForks)
    const functions = receipt.fork ? forkable(program) : []
    const usual = functions.flatMap(({ index, isCopied }, ordinal) =>
      isCopied && wanted.has(names.get(index) ?? "") ? [ordinal] : [],
    )
    return { usual, unknownForks: usualForks.filter((name) => !known.has(name)) }
  }
  return {
    kind: preparation.kind,
    prepare(stripped, named) {
      const { bytes, operation } = preparation.prepare(stripped, named)
      assert.ok(named || usualForks.length === 0, "A list of functions needs their names")
      const { usual, unknownForks } =
        named && usualForks.length > 0
          ? usualIn(bytes, named, operation)
          : { usual: [], unknownForks: [] }
      const packed = pack(new Uint8Array(bytes), copy, {
        ...options,
        hash: (all) => programBytesIdentity(all).sha256,
        usual,
      })
      const files = (packed.isInside ? [] : packed.copies).map((copies, file) => {
        const suffix = programCopySuffixes[file]
        assert.ok(suffix, "More files of copies than a page asks for")
        return { suffix, bytes: copies }
      })
      const output = programBytesIdentity(packed.bytes)
      return {
        bytes: packed.bytes,
        files,
        operation: {
          ...operation,
          output,
          receipt: { ...operation.receipt, output },
          packed: {
            program: programBytesIdentity(bytes),
            copies: files.map(({ suffix, bytes: copies }) => ({
              suffix,
              ...programBytesIdentity(copies),
            })),
            unknownForks,
          },
        },
      }
    },
    validate: preparation.validate,
    companion: {
      suffix: preparedModuleSuffix,
      render: (base, { receipt, packed }) =>
        preparedReference(
          base,
          receipt,
          packed.copies.map(({ suffix }) => suffix),
        ),
    },
  }
}
