import ts from "typescript-api"

/** Expressions that only change a type leave the value alone. */
export function unwrap(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression
  return current
}

/** The outermost expression that still has this node's value. */
export function wrapped(node: ts.Expression): ts.Expression {
  let current = node
  while (
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent)) &&
    current.parent.expression === current
  )
    current = current.parent
  return current
}

/** The first node in the source, outermost first, that passes a test. */
export function findNode(node: ts.Node, test: (node: ts.Node) => boolean): ts.Node | undefined {
  return test(node) ? node : ts.forEachChild(node, (child) => findNode(child, test))
}

/** Stops the pack, naming the file and line, if any node passes the test. */
export function refuse(
  file: ts.SourceFile,
  path: string,
  test: (node: ts.Node) => boolean,
  problem: string,
): void {
  const found = findNode(file, test)
  if (!found) return
  const { line } = file.getLineAndCharacterOfPosition(found.getStart(file))
  throw new Error(`${path}:${line + 1} ${problem}`)
}

function isAssignment(node: ts.Node): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
}

/** Whether a literal is the pattern of a destructuring assignment, so its values are written. */
function isAssignmentPattern(node: ts.Node): boolean {
  const { parent } = node
  if (isAssignment(parent)) return parent.left === node
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === node
  if (ts.isParenthesizedExpression(parent) || ts.isSpreadElement(parent))
    return isAssignmentPattern(parent)
  if (ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent))
    return isAssignmentPattern(parent)
  if (ts.isPropertyAssignment(parent) || ts.isSpreadAssignment(parent))
    return isAssignmentPattern(parent.parent)
  return false
}

/** Whether evaluating this property access writes to or deletes the property. */
export function isWritten(access: ts.Expression): boolean {
  const node = wrapped(access)
  const { parent } = node
  if (ts.isDeleteExpression(parent)) return true
  if (ts.isPostfixUnaryExpression(parent)) return true
  if (ts.isPrefixUnaryExpression(parent))
    return (
      parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken
    )
  return isAssignmentPattern(node)
}

const isConstList = (node: ts.Node): boolean =>
  ts.isVariableDeclarationList(node) &&
  (node.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const

/** A `const` with an initializer at the top level of a module. */
export function isModuleConst(node: ts.Node): node is ts.VariableDeclaration {
  return (
    ts.isVariableDeclaration(node) &&
    node.initializer !== undefined &&
    isConstList(node.parent) &&
    ts.isVariableStatement(node.parent.parent) &&
    ts.isSourceFile(node.parent.parent.parent)
  )
}

/** Whether a name is written in a type, including `typeof Table.A`, so it never runs. */
export function isInType(node: ts.Node): boolean {
  let current = node
  while (ts.isIdentifier(current) || ts.isQualifiedName(current)) current = current.parent
  return ts.isTypeNode(current) && !isRunHeritage(current)
}

/** The class after `extends` is evaluated, although its syntax is also that of a type. */
const isRunHeritage = (node: ts.TypeNode): boolean =>
  ts.isExpressionWithTypeArguments(node) &&
  ts.isHeritageClause(node.parent) &&
  node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
  ts.isClassLike(node.parent.parent)
