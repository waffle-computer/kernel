/** What stands between the module beside a program and the imports that it calls when the kernel can't make a call. */
import {
  argumentsOf,
  type Broken,
  CALL,
  END,
  EXTERNREF,
  I32,
  innerOf,
  JS_TAG,
  listed,
  LOCAL_GET,
  LOCAL_TEE,
  RETURN,
  section,
  signed,
  SLOW,
  typeOf,
  typesOf,
  unsigned,
} from "../../../abi/gate.ts"
import { guarded } from "../../../abi/module-shape.ts"

type Bytes = readonly number[]
/**
 * A call by the letters of its arguments, as in `abi/gate.ts`, and what makes it. That answers `SLOW` to leave it to the import that was
 * there before.
 */
export type InFront = readonly [signature: string, call: (...given: never[]) => number]
export type Calls = Readonly<Record<string, InFront>>

const Kind = { FUNCTION: 0, GLOBAL: 3, TAG: 4 } as const
const Section = { TYPE: 1, IMPORT: 2, FUNCTION: 3, EXPORT: 7, CODE: 10 } as const
const Op = { CONST: 0x41, NOT_EQUAL: 0x47, IF: 0x04, NO_RESULT: 0x40, GLOBAL_SET: 0x24 } as const
const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
const IS_MUTABLE = 1
/** The modules from which it imports. */
const From = { FIRST: "first", THEN: "then", HOST: "host" } as const

const named = (name: string): number[] =>
  unsigned(name.length).concat(Array.from(name, (letter) => letter.charCodeAt(0)))
const imported = (module: string, name: string, kind: number, type: Bytes): number[] =>
  named(module).concat(named(name), kind, type)

/** One function for each signature. By its number it is exported, and what it calls is imported. */
function moduleOf(signatures: readonly string[]): WebAssembly.Module {
  const count = signatures.length
  const types = signatures.flatMap((signature) => [
    typeOf(typesOf(signature), I32),
    typeOf(innerOf(signature), I32),
  ])
  const functions = (module: string, type: (i: number) => number): number[][] =>
    signatures.map((_, i) => imported(module, String(i), Kind.FUNCTION, unsigned(type(i))))
  const whole = (i: number): number => 2 * i
  const imports = functions(From.FIRST, (i) => whole(i) + 1).concat(
    functions(From.THEN, whole),
    [imported(From.HOST, "broken", Kind.GLOBAL, [EXTERNREF, IS_MUTABLE])],
    [imported(From.HOST, "thrown", Kind.TAG, [0].concat(unsigned(types.length)))],
  )
  const exports = signatures.map((_, i) =>
    named(String(i)).concat(Kind.FUNCTION, unsigned(2 * count + i)),
  )
  const bodies = signatures.map((signature, i) => {
    const body = bodyOf(signature, i, count + i)
    return unsigned(body.length).concat(body)
  })
  return new WebAssembly.Module(
    new Uint8Array(
      HEADER.concat(
        section(Section.TYPE, listed(types.concat([typeOf([EXTERNREF])]))),
        section(Section.IMPORT, listed(imports)),
        section(Section.FUNCTION, listed(signatures.map((_, i) => unsigned(whole(i))))),
        section(Section.EXPORT, listed(exports)),
        section(Section.CODE, listed(bodies)),
      ),
    ),
  )
}
/** Calls `first`, and when that answers `SLOW`, calls `then` with the same arguments. */
function bodyOf(signature: string, first: number, then: number): number[] {
  const result = signature.length
  const code = argumentsOf(signature).concat(
    [CALL],
    unsigned(first),
    [LOCAL_TEE, result, Op.CONST],
    signed(SLOW),
    [Op.NOT_EQUAL, Op.IF, Op.NO_RESULT, LOCAL_GET, result, RETURN, END],
    Array.from(signature).flatMap((_, i) => [LOCAL_GET, i]),
    [CALL],
    unsigned(then),
  )
  return listed([[1, I32]]).concat(guarded(code, I32, [Op.GLOBAL_SET, 0, 0]), END)
}

const modules = new Map<string, WebAssembly.Module>()
/**
 * Puts each of the calls in front of the import with its name. It is a function of Wasm, because the import may wait, and no JavaScript
 * may stand between a program and its wait. All of them are in one module, which costs a program less to begin with than one for each.
 */
export function putInFront(
  imports: Record<string, WebAssembly.ImportValue>,
  calls: Calls,
  broken: Broken,
): void {
  const names = Object.keys(calls)
  const signatures = names.map((name) => calls[name]![0])
  const key = signatures.join()
  let module = modules.get(key)
  if (!module) modules.set(key, (module = moduleOf(signatures)))
  const { exports } = new WebAssembly.Instance(module, {
    [From.FIRST]: Object.fromEntries(
      names.map((name, i) => [i, calls[name]![1] as WebAssembly.ImportValue]),
    ),
    [From.THEN]: Object.fromEntries(names.map((name, i) => [i, imports[name]!])),
    [From.HOST]: { broken, thrown: JS_TAG },
  })
  names.forEach((name, i) => (imports[name] = exports[i] as WebAssembly.ImportValue))
}
