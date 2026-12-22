import ts from "typescript-api"
import { exportedDeclarations } from "./exports.ts"
import { findKeySites, type KeySite } from "./key-sites.ts"
import { createOperandTypes, type OperandTypes } from "./operand-types.ts"
import type { PackageProgram } from "./program.ts"
import { isMemberAccess, type References } from "./references.ts"
import { wrapped } from "./syntax.ts"

/**
 * Decides which classes may have short private names. Every other class keeps its names: one an
 * application or a value we do not follow could extend, and one whose instances reach an
 * operation that sees property names.
 */

/** Why a whole class keeps its private names. */
export const ClassDoubt = {
  exported: "an application can import its class and extend it",
  value: "its class is used as a value, not only to construct, extend or test",
  observed: "its instances reach an operation that sees property names",
} as const
export type ClassDoubt = (typeof ClassDoubt)[keyof typeof ClassDoubt]

/**
 * Operations on operands whose types do not say what they are, checked by hand, by file. For a
 * type parameter, the check replaces the parameter's limit.
 */
export type CheckedOperands = Readonly<
  Record<
    string,
    {
      readonly operations: readonly string[]
      /** Why a renamed member cannot matter there. */
      readonly reason: string
    }
  >
>

const PROTOTYPE = "prototype"

function isPlainClassUse(use: ts.Expression): boolean {
  const node = wrapped(use)
  const { parent } = node
  if (ts.isNewExpression(parent)) return parent.expression === node
  if (ts.isExpressionWithTypeArguments(parent)) return true
  if (ts.isBinaryExpression(parent))
    return parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
  return isMemberAccess(node) && (parent as ts.PropertyAccessExpression).name.text !== PROTOTYPE
}

/** The classes in the shipped files, and the class each one extends. */
function collectClasses(
  { files }: PackageProgram,
  references: References,
): ReadonlyMap<ts.ClassLikeDeclaration, ts.Declaration | undefined> {
  const found = new Map<ts.ClassLikeDeclaration, ts.Declaration | undefined>()
  const baseOf = (node: ts.ClassLikeDeclaration): ts.Declaration | undefined => {
    const clause = node.heritageClauses?.find(({ token }) => token === ts.SyntaxKind.ExtendsKeyword)
    const base = clause?.types[0]?.expression
    const name = base && ts.isPropertyAccessExpression(base) ? base.name : base
    return name && ts.isIdentifier(name) ? references.symbol(name)?.valueDeclaration : undefined
  }
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) found.set(node, baseOf(node))
    ts.forEachChild(node, visit)
  }
  for (const file of files) visit(file)
  return found
}

export interface KeptNames {
  /** Classes that keep every private name. */
  readonly classes: ReadonlyMap<ts.Node, ClassDoubt>
  /** Single names a class keeps because some code asks for them by a literal key. */
  readonly members: ReadonlyMap<ts.Node, ReadonlySet<string>>
}

export function keptNames(
  packageProgram: PackageProgram,
  references: References,
  checked: CheckedOperands,
): KeptNames {
  const { checker, entries, path } = packageProgram
  const classes = collectClasses(packageProgram, references)
  const kept = new Map<ts.Node, ClassDoubt>()
  const members = new Map<ts.Node, Set<string>>()

  /** A subclass instance holds its base's members, so what keeps one keeps the other. */
  function keep(node: ts.ClassLikeDeclaration, doubt: ClassDoubt): void {
    if (!kept.has(node)) kept.set(node, doubt)
    const base = classes.get(node)
    if (base && ts.isClassLike(base) && base !== node) keep(base, doubt)
  }

  const exported = exportedDeclarations(checker, entries)
  for (const node of classes.keys()) {
    const bound = node.name && checker.getSymbolAtLocation(node.name)
    if (exported.has(node)) keep(node, ClassDoubt.exported)
    else if (!bound || !references.uses(bound).every(isPlainClassUse)) keep(node, ClassDoubt.value)
  }

  const operandTypes = createOperandTypes(packageProgram)
  const instances = Array.from(classes.keys(), (node) => ({
    node,
    type: checker.getTypeAtLocation(node),
    /** A generic class fits more types than the checker can be asked about, so names decide. */
    generic: (node.typeParameters?.length ?? 0) > 0,
  }))
  const fitting = new Map<ts.Type, readonly ts.ClassLikeDeclaration[]>()

  function namesFit(type: ts.Type, target: ts.Type): boolean {
    const members = target.getProperties()
    const needed = members.filter((member) => !(member.flags & ts.SymbolFlags.Optional))
    return needed.length > 0
      ? needed.every((member) => type.getProperty(member.name))
      : members.some((member) => type.getProperty(member.name))
  }

  function classesOf(target: ts.Type): readonly ts.ClassLikeDeclaration[] {
    const known = fitting.get(target)
    if (known) return known
    // Built-in interfaces such as `WebAssembly.Module` declare no members, and all classes fit.
    if (target.getProperties().length === 0) return []
    const found = instances
      .filter(
        ({ type, generic }) =>
          // Comparing names is much faster and rules most classes out.
          namesFit(type, target) && (generic || checker.isTypeAssignableTo(type, target)),
      )
      .map(({ node }) => node)
    fitting.set(target, found)
    return found
  }

  function keepMembers(node: ts.ClassLikeDeclaration, names: readonly string[]): void {
    const own = members.get(node) ?? new Set()
    for (const name of names) own.add(name)
    members.set(node, own)
    const base = classes.get(node)
    if (base && ts.isClassLike(base) && base !== node) keepMembers(base, names)
  }

  /** A literal key can only find the member it names. */
  function visitNames(names: readonly string[], types: OperandTypes | undefined): void {
    if (names.length === 0) return
    const everything = !types || types.wide !== undefined
    const found = everything
      ? Array.from(classes.keys())
      : Array.from(types.objects).flatMap(classesOf)
    for (const node of found) keepMembers(node, names)
  }

  const allowed = new Set(
    Object.entries(checked).flatMap(([file, { operations }]) =>
      operations.map((operation) => `${file}: ${operation}`),
    ),
  )
  const used = new Set<string>()
  const unchecked: string[] = []

  function visitSite({ node, operand, operation, deep, names }: KeySite): void {
    const types = operand && operandTypes(operand, deep)
    if (names) return visitNames(names, types)
    const file = node.getSourceFile()
    const label = `${path(file)}: ${operation}`
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
    if (types?.generic && allowed.has(label)) return void used.add(label)
    if (!types || types.wide) {
      if (!allowed.has(label))
        unchecked.push(`${label} at line ${line} (${types?.wide ?? "not followed"})`)
      used.add(label)
    }
    for (const type of types?.objects ?? [])
      for (const found of classesOf(type)) keep(found, ClassDoubt.observed)
  }

  for (const site of findKeySites(packageProgram)) visitSite(site)
  const stale = Array.from(allowed).filter((label) => !used.has(label))
  const problems = [
    ["These see the names of objects whose types do not say what they are", unchecked],
    ["Nothing needs these checked operands", stale],
  ] as const
  const found = problems.filter(([, labels]) => labels.length > 0)
  if (found.length > 0)
    throw new Error(
      found.map(([title, labels]) => [`${title}:`].concat(labels).join("\n")).join("\n"),
    )
  return { classes: kept, members }
}
