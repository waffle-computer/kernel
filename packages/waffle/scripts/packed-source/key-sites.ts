import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { choices, isAssignmentPattern, isInType, unwrap, wrapped } from "./syntax.ts"

/**
 * Finds the places that see or copy an object's property names when the program runs, where a
 * shortened name would show. `console` output is not one: nothing in the program reads it back.
 */
export interface KeySite {
  readonly node: ts.Node
  /** The operation, as the list of checked operands spells it. */
  readonly operation: string
  /** The object whose names it sees. Absent when the operation is handed on as a value. */
  readonly operand?: ts.Expression | ts.ObjectBindingPattern
  /** It also sees the names of every object the operand holds. */
  readonly deep: boolean
  /** The only names it can see, when its key is one of a few literals. */
  readonly names?: readonly string[]
}

const Operand = {
  /** The first argument. */
  first: "first",
  /** Every argument. */
  every: "every",
  /** The object the method is called on. */
  receiver: "receiver",
} as const
interface Observer {
  readonly name: string
  readonly operand: (typeof Operand)[keyof typeof Operand]
  readonly deep: boolean
  /** The second argument is the one name it sees. */
  readonly keyed?: boolean
}

const shallow = (name: string): Observer => ({ name, operand: Operand.first, deep: false })
const deep = (name: string): Observer => ({ name, operand: Operand.first, deep: true })
const POST_MESSAGE = "postMessage"
const CLONE = "structuredClone"
const WORKER_DATA = "workerData"

const REFLECT_KEYED = ["defineProperty", "deleteProperty", "get", "has", "set"]
const DESCRIPTOR = "getOwnPropertyDescriptor"
const named = (owner: string, label: string, names: readonly string[], keyed: boolean) =>
  names.map((name) => [`${owner}.${name}`, { ...shallow(`${label}.${name}`), keyed }] as const)

/** Built-in functions that see names, by the interface that declares them and their own name. */
const OBSERVERS: ReadonlyMap<string, Observer> = new Map<string, Observer>(
  named("ObjectConstructor", "Object", ["defineProperty", DESCRIPTOR, "hasOwn"], true).concat(
    named("ObjectConstructor", "Object", ["defineProperties", "entries", "keys", "values"], false),
    named("ObjectConstructor", "Object", [`${DESCRIPTOR}s`, "getOwnPropertyNames"], false),
    named("Reflect", "Reflect", REFLECT_KEYED.concat(DESCRIPTOR), true),
    named("Reflect", "Reflect", ["ownKeys"], false),
  ),
)
  .set("Object.hasOwnProperty", { ...shallow("hasOwnProperty"), operand: Operand.receiver })
  .set("Object.propertyIsEnumerable", {
    ...shallow("propertyIsEnumerable"),
    operand: Operand.receiver,
  })
  .set("ObjectConstructor.assign", { ...shallow("Object.assign"), operand: Operand.every })
  .set("ProxyConstructor.new", shallow("new Proxy"))
  .set("JSON.stringify", deep("JSON.stringify"))
  .set("IDBObjectStore.add", deep("IDBObjectStore.add"))
  .set("IDBObjectStore.put", deep("IDBObjectStore.put"))
  .set("IDBCursor.update", deep("IDBCursor.update"))
  .set(CLONE, deep(CLONE))
const APPLIERS: ReadonlySet<string> = new Set(["call", "apply", "bind"])

/** The literal names a key can be. A number or symbol is never a private name. */
function literalNames(checker: ts.TypeChecker, type: ts.Type): readonly string[] | undefined {
  if (type.isUnion()) {
    const parts = type.types.map((part) => literalNames(checker, part))
    return parts.every((part) => part !== undefined) ? parts.flat() : undefined
  }
  if (type.isStringLiteral()) return [type.value]
  if (type.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Never))
    return []
  const constraint = checker.getBaseConstraintOfType(type)
  return constraint && constraint !== type ? literalNames(checker, constraint) : undefined
}

export function findKeySites({ checker, program, rewritten }: PackageProgram): KeySite[] {
  const sites: KeySite[] = []
  const add = (node: ts.Node, operation: string, operand: KeySite["operand"], isDeep = false) =>
    sites.push({ node, operation, operand, deep: isDeep })

  /** A signature's own name and the built-in interface or namespace that declares it. */
  function declared({ declaration }: ts.Signature): readonly [owner: string, name: string] {
    if (!declaration) return ["", ""]
    // A property with a function type is named by the property.
    const named = ts.isPropertySignature(declaration.parent) ? declaration.parent : declaration
    const name = ts.isConstructSignatureDeclaration(declaration)
      ? "new"
      : (ts.getNameOfDeclaration(named as ts.Declaration)?.getText() ?? "")
    if (!program.isSourceFileDefaultLibrary(declaration.getSourceFile())) return ["", name]
    const { parent } = declaration
    if (ts.isInterfaceDeclaration(parent)) return [parent.name.text, name]
    return [ts.isModuleBlock(parent) ? parent.parent.name.text : name, name]
  }

  function signatures(type: ts.Type): readonly ts.Signature[] {
    const known = checker.getNonNullableType(type)
    return known.getCallSignatures().concat(known.getConstructSignatures())
  }

  function observerOfType(type: ts.Type): Observer | undefined {
    for (const signature of signatures(type)) {
      const [owner, name] = declared(signature)
      // Our own ports and wrappers declare this method too, and all of them clone.
      if (name === POST_MESSAGE) return deep(POST_MESSAGE)
      const found = OBSERVERS.get(owner === name ? name : `${owner}.${name}`)
      if (found) return found
    }
    return undefined
  }

  /** The operation a function value performs, whatever name it has been given. */
  function observer(callee: ts.Expression): Observer | undefined {
    const target = unwrap(callee)
    if (ts.isPropertyAccessExpression(target) && target.name.text === POST_MESSAGE)
      return deep(POST_MESSAGE)
    return observerOfType(checker.getTypeAtLocation(target))
  }

  const isReflectApply = (callee: ts.Expression): boolean =>
    signatures(checker.getTypeAtLocation(callee)).some(
      (signature) => declared(signature).join(".") === "Reflect.apply",
    )

  function visitArguments(
    node: ts.CallExpression | ts.NewExpression,
    { name, operand, deep, keyed }: Observer,
    values: readonly ts.Expression[],
  ): void {
    const [target, key] = values
    if (keyed && target && key && !ts.isSpreadElement(target) && !ts.isSpreadElement(key))
      return visitKey(node, name, key, target)
    const callee = unwrap(node.expression)
    if (operand === Operand.receiver)
      return void add(
        node,
        name,
        ts.isPropertyAccessExpression(callee) ? callee.expression : undefined,
      )
    const seen = operand === Operand.every ? values : values.slice(0, 1)
    for (const value of seen) add(node, name, ts.isSpreadElement(value) ? undefined : value, deep)
  }

  /** `Reflect.apply(f, receiver, [value])` sees the value, unless the list is built elsewhere. */
  function visitApplied(node: ts.CallExpression, applied: Observer, list: ts.Expression): void {
    const lists = choices(list)
    if (!lists.every(ts.isArrayLiteralExpression)) return void add(node, applied.name, undefined)
    for (const { elements } of lists) visitArguments(node, applied, elements)
  }

  function visitCall(node: ts.CallExpression | ts.NewExpression): void {
    const values = Array.from(node.arguments ?? [])
    const direct = observer(node.expression)
    if (direct) return visitArguments(node, direct, values)
    if (!ts.isCallExpression(node)) return
    if (values.length === 3 && isReflectApply(node.expression)) {
      const applied = observer(values[0]!)
      return applied && visitApplied(node, applied, values[2]!)
    }
    const callee = unwrap(node.expression)
    if (!ts.isPropertyAccessExpression(callee) || !APPLIERS.has(callee.name.text)) return
    const applied = observer(callee.expression)
    if (!applied) return
    // `f.call(receiver, value)` sees the value. `apply` and `bind` hide it.
    const value = callee.name.text === "call" ? values[1] : undefined
    const operand = applied.operand === Operand.receiver ? values[0] : value
    add(node, applied.name, operand, applied.deep)
  }

  /** Whether naming a function here calls it, or gives it a name whose calls are seen too. */
  function isFollowed(node: ts.Expression): boolean {
    const value = wrapped(node)
    const { parent } = value
    if (ts.isConditionalExpression(parent)) return parent.condition === value || isFollowed(parent)
    if (ts.isCallExpression(parent) && isReflectApply(parent.expression))
      return parent.arguments[0] === value
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent))
      return parent.expression === value || isExpected(value)
    if (ts.isVariableDeclaration(parent))
      return observerOfType(checker.getTypeAtLocation(parent.name)) !== undefined
    if (ts.isPropertyAccessExpression(parent)) return parent.expression === value
    if (ts.isBinaryExpression(parent)) return isFollowedOperand(value, parent)
    if (ts.isTypeOfExpression(parent) || ts.isIfStatement(parent)) return true
    return ts.isPrefixUnaryExpression(parent) || isExpected(value)
  }

  /** Where the declared type still names the operation, calls through the new name are seen. */
  function isExpected(value: ts.Expression): boolean {
    const type = checker.getContextualType(value)
    return type !== undefined && observerOfType(type) !== undefined
  }

  function isFollowedOperand(value: ts.Expression, parent: ts.BinaryExpression): boolean {
    const operator = parent.operatorToken.kind
    if (operator === ts.SyntaxKind.QuestionQuestionToken) return isFollowed(parent)
    if (operator !== ts.SyntaxKind.EqualsToken) return false
    return parent.left === value || observer(parent.left) !== undefined
  }

  function visitName(node: ts.Identifier): void {
    const { parent } = node
    const access = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node
    if (!isExpressionName(node)) return
    const found = observer(access)
    if (found && !isFollowed(access)) add(access, `${found.name} as a value`, undefined)
  }

  function visitKey(
    node: ts.Node,
    operation: string,
    key: ts.Expression,
    operand: NonNullable<KeySite["operand"]>,
  ): void {
    const names = literalNames(checker, checker.getTypeAtLocation(key))
    sites.push({ node, operation, operand, deep: false, names })
  }

  function visitPattern(node: ts.BindingElement): void {
    if (!ts.isObjectBindingPattern(node.parent)) return
    if (node.dotDotDotToken) add(node, "rest pattern", node.parent)
    if (node.propertyName && ts.isComputedPropertyName(node.propertyName))
      visitKey(node, "computed access", node.propertyName.expression, node.parent)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return
    if (ts.isIdentifier(node)) visitName(node)
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) visitCall(node)
    if (ts.isSpreadAssignment(node)) {
      const collects = isAssignmentPattern(node.parent)
      add(node, collects ? "rest pattern" : "object spread", collects ? undefined : node.expression)
    }
    // Node copies this option into the Worker it starts.
    if (ts.isPropertyAssignment(node) && node.name.getText() === WORKER_DATA)
      add(node, WORKER_DATA, node.initializer, true)
    if (ts.isBindingElement(node)) visitPattern(node)
    if (ts.isForInStatement(node)) add(node, "for…in", node.expression)
    if (ts.isElementAccessExpression(node))
      visitKey(node, "computed access", node.argumentExpression, node.expression)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword)
      visitKey(node, "in", node.left, node.right)
    ts.forEachChild(node, visit)
  }
  for (const file of rewritten) visit(file)
  return sites
}

/** Whether a name is evaluated, rather than declared, imported, exported or part of a type. */
function isExpressionName(node: ts.Identifier): boolean {
  const { parent } = node
  if (isInType(node) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false
  if (ts.isPropertyAccessExpression(parent)) return true
  if (ts.isShorthandPropertyAssignment(parent)) return true
  const { name } = parent as { name?: ts.Node }
  return name !== node && !ts.isBindingElement(parent)
}
