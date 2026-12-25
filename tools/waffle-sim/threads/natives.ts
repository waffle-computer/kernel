/**
 * Functions of the language that read a whole array, or one element by its name, and so go past the scheduler without a step.
 * With shared memory they are refused. Others are not seen, such as `a["5"]`, `{ ...a }`, `f.apply(null, a)` or a method that is
 * borrowed from another array. `docs/development.md` has all that are known.
 */
import { realm } from "./realm.ts"
import { isShared, refuse } from "./views.ts"

const { apply } = Reflect
const isUnderTest = (value: unknown): boolean =>
  isShared(value) || (value instanceof SharedArrayBuffer && realm.idOf(value) !== undefined)

function guarded<Args extends unknown[], Result>(
  name: string,
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  return function (this: unknown, ...args: Args): Result {
    if (isUnderTest(this) || args.some(isUnderTest)) refuse(name)
    return apply(run, this, args) as Result
  }
}
/** In the thread of an actor, before it loads any code under test. */
export function guardNatives(): void {
  Reflect.get = guarded("Reflect.get", Reflect.get)
  Reflect.set = guarded("Reflect.set", Reflect.set)
  Reflect.apply = guarded("Reflect.apply", apply) as typeof apply
  Object.values = guarded("Object.values", Object.values)
  Object.entries = guarded("Object.entries", Object.entries)
  Object.assign = guarded("Object.assign", Object.assign)
  TextDecoder.prototype.decode = guarded("TextDecoder", TextDecoder.prototype.decode)
  SharedArrayBuffer.prototype.slice = guarded("slice", SharedArrayBuffer.prototype.slice)
}
