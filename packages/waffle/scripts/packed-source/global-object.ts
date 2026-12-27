import ts from "typescript-api"
import { isInType, isWritten, refuse, unwrap, wrapped } from "./syntax.ts"

const GLOBAL = "Object"
const FREEZE = "freeze"
const LISTEN = "addEventListener"
/** Inherited members such as `valueOf` and `constructor` can hand out `Object` itself. */
const OWN_MEMBERS: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object))

/** Whether an expression is the object of a plain read of one of `Object`'s own members. */
function readsOwnMember(object: ts.Expression): boolean {
  const node = wrapped(object)
  const { parent } = node
  if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node) return false
  return OWN_MEMBERS.has(parent.name.text) && !isWritten(parent)
}

/** Whether a string is the event in `target.addEventListener("freeze", …)`. Chromium has one with that name. */
function isEventName(node: ts.StringLiteralLike): boolean {
  const { parent } = node
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) return false
  const { expression } = parent
  return ts.isPropertyAccessExpression(expression) && expression.name.text === LISTEN
}
function couldChangeFreeze(node: ts.Node): boolean {
  if (ts.isStringLiteralLike(node)) {
    if (ts.isLiteralTypeNode(node.parent)) return false
    return node.text === GLOBAL || (node.text === FREEZE && !isEventName(node))
  }
  if (!ts.isIdentifier(node)) return false
  const { parent, text } = node
  const access = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : undefined
  if (text === FREEZE) return access !== undefined && isWritten(access)
  // `globalThis.Object` follows the same rule as `Object`.
  return text === GLOBAL && !isInType(node) && !readsOwnMember(access ?? node)
}

/**
 * A frozen table is constant only while `Object.freeze` is the built-in one. So a shipped module
 * may read or call `Object.name`, and nothing else: it may not store, pass or redeclare `Object`,
 * write a member called `freeze`, or spell either name in a string. Only the event called `freeze`
 * may be named, where a module listens for it. This looks at names, not at where values go. An
 * application that replaces built-ins before it loads the package is out of scope.
 */
export function refuseObjectChanges(file: ts.SourceFile, path: string): void {
  refuse(file, path, couldChangeFreeze, "could change Object.freeze, which packing relies on")
}

/** Whether an expression names `Object.freeze`. No shipped module can give `Object` a new meaning. */
export function isObjectFreeze(expression: ts.Expression): boolean {
  const node = unwrap(expression)
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== FREEZE) return false
  return ts.isIdentifier(node.expression) && node.expression.text === GLOBAL
}
