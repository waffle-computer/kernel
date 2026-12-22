import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { choices, isConstList } from "./syntax.ts"

/** What an operand's type says about the objects it can be. */
export interface OperandTypes {
  /** Object types the operand, and what a deep operation finds inside it, can have. */
  readonly objects: ReadonlySet<ts.Type>
  /** Where its type stops saying what it is, if it does: `any`, `unknown`, `object`, `{}`. */
  readonly wide: string | undefined
  /** It is a type parameter, whose limit says what an object has at least, not what it is. */
  readonly generic: boolean
}

const ANYTHING = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["Function", "Object"])

export function createOperandTypes({ checker, program }: PackageProgram) {
  const isBuiltIn = (type: ts.Type): boolean =>
    type.symbol?.declarations?.some((declaration) =>
      program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
    ) ?? false

  function acceptsAnyObject(type: ts.Type): boolean {
    if (type.flags & ANYTHING) return true
    if (!(type.flags & ts.TypeFlags.Object)) return false
    if (GLOBAL_OBJECTS.has(type.symbol?.name) && isBuiltIn(type)) return true
    const values = type.getStringIndexType()
    if (values) return (values.flags & ANYTHING) !== 0
    const holds =
      type.getProperties().length + type.getCallSignatures().length > 0 ||
      type.getNumberIndexType() !== undefined
    return !holds && !isBuiltIn(type)
  }

  /** Inside a message, `{}` is the other branch of an optional field rather than any object. */
  const isEmptyLiteral = (type: ts.Type): boolean =>
    type.getProperties().length === 0 &&
    (type.symbol?.declarations?.some(ts.isObjectLiteralExpression) ?? false)

  /** The parts of a type that can be objects, with type parameters replaced by their limits. */
  function parts(type: ts.Type): readonly ts.Type[] {
    if (type.isUnion()) return type.types.flatMap(parts)
    if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection | ANYTHING)) return [type]
    if (!(type.flags & ts.TypeFlags.Instantiable)) return []
    const limit = checker.getBaseConstraintOfType(type) ?? checker.getUnknownType()
    return limit === type ? [checker.getUnknownType()] : parts(limit)
  }

  function innerTypes(type: ts.Type): readonly (readonly [path: string, type: ts.Type])[] {
    if (isBuiltIn(type) || checker.isTupleType(type))
      return checker
        .getTypeArguments(type as ts.TypeReference)
        .map((inner) => ["<>", inner] as const)
    const members = checker
      .getPropertiesOfType(type)
      .map((member): [string, ts.Type] => [`.${member.name}`, checker.getTypeOfSymbol(member)])
    const values = type.getStringIndexType()
    if (values) members.push(["[]", values])
    return members
  }

  /** Adds every object type found, and returns the first path whose type accepts anything. */
  function collect(
    type: ts.Type,
    deep: boolean,
    objects: Set<ts.Type>,
    path: string,
  ): string | undefined {
    let wide: string | undefined
    for (const part of parts(type)) {
      if (path && isEmptyLiteral(part)) continue
      const everything = part.isIntersection()
        ? part.types.every(acceptsAnyObject)
        : acceptsAnyObject(part)
      if (everything) {
        wide ??= path || "itself"
        continue
      }
      if (objects.has(part) || part.getCallSignatures().length > 0) continue
      objects.add(part)
      if (!deep) continue
      for (const [name, inner] of innerTypes(part))
        wide = collect(inner, deep, objects, path + name) ?? wide
    }
    return wide
  }

  /** The values an operand can have, looking through a `const` declared without a type. */
  function values(operand: ts.Expression): readonly ts.Expression[] {
    return choices(operand).flatMap((value) => {
      if (!ts.isIdentifier(value)) return [value]
      const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration
      if (!declaration || !ts.isVariableDeclaration(declaration)) return [value]
      const { initializer, type, parent } = declaration
      if (!initializer || type || !isConstList(parent)) return [value]
      const built = choices(initializer)
      return built.some(ts.isObjectLiteralExpression) ? built : [value]
    })
  }

  /** The type of `this` is a parameter too, declared by the class itself. */
  const isGeneric = (type: ts.Type): boolean =>
    type.isTypeParameter() &&
    (type.symbol?.declarations?.some(ts.isTypeParameterDeclaration) ?? false)

  return function operandTypes(
    operand: ts.Expression | ts.ObjectBindingPattern,
    deep: boolean,
  ): OperandTypes {
    const objects = new Set<ts.Type>()
    let wide: string | undefined
    let generic = false
    for (const value of ts.isObjectBindingPattern(operand) ? [operand] : values(operand)) {
      if (!deep && ts.isObjectLiteralExpression(value)) continue
      const type = checker.getTypeAtLocation(value)
      generic ||= isGeneric(type)
      wide = collect(type, deep, objects, "") ?? wide
    }
    return { objects, wide, generic }
  }
}
