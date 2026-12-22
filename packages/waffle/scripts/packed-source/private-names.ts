import ts from "typescript-api"
import type { TextEdit } from "./program.ts"
import { unwrap } from "./syntax.ts"

/**
 * Shortens TypeScript `private` member names, one file at a time and from syntax alone.
 *
 * TypeScript only lets a class body name its own private members, so one file holds every use. A
 * member is renamed when each use is `this.name` with `this` bound to its class. Any other mention
 * leaves that member alone: another receiver, destructuring, a string, or a rebound `this`.
 * Classes that extend another keep their names, because the base class numbers its own.
 */

/** Why a private member keeps its name. */
export const NameDoubt = {
  extends: "its class extends another",
  use: "a use is not a plain `this.name`",
  reflected: "its class hands out or copies `this` by key",
} as const
export type NameDoubt = (typeof NameDoubt)[keyof typeof NameDoubt]

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
/** Every short name, and nothing the source may spell itself. */
const SHORT_NAME = /^\$[a-zA-Z]+$/

function shortName(index: number): string {
  let name = ""
  for (let rest = index; rest >= 0; rest = Math.floor(rest / ALPHABET.length) - 1)
    name = ALPHABET[rest % ALPHABET.length]! + name
  return `$${name}`
}

interface Member {
  readonly name: string
  readonly edits: TextEdit[]
  /** The constructor whose parameter declares this member. */
  readonly constructor?: ts.ConstructorDeclaration
  uses: number
  doubt?: NameDoubt
}

const isPrivate = (node: ts.Declaration): boolean =>
  (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) !== 0

function collectMembers(node: ts.ClassLikeDeclaration): Map<string, Member> {
  const found = new Map<string, Member>()
  const add = (declaration: ts.Declaration, constructor?: ts.ConstructorDeclaration) => {
    const name = ts.getNameOfDeclaration(declaration)
    if (!isPrivate(declaration) || !name || !ts.isIdentifier(name)) return
    const member = found.get(name.text) ?? { name: name.text, edits: [], constructor, uses: 0 }
    member.uses++
    if (!constructor) member.edits.push({ start: name.getStart(), end: name.end, text: "" })
    found.set(name.text, member)
  }
  for (const member of node.members) {
    if (!ts.isConstructorDeclaration(member)) {
      add(member)
      continue
    }
    for (const parameter of member.parameters)
      if (ts.isParameterPropertyDeclaration(parameter, member)) add(parameter, member)
  }
  return found
}

/** Globals whose functions read or write an object's properties by key. */
const REFLECTORS: ReadonlySet<string> = new Set(["JSON", "Object", "Reflect"])

/** `this` handed to a function that reads or writes properties by key. */
function reflectsThis(node: ts.Node): boolean {
  if (node.kind !== ts.SyntaxKind.ThisKeyword) return false
  const { parent } = node
  if (ts.isSpreadAssignment(parent)) return true
  if (!ts.isCallExpression(parent)) return false
  const callee = unwrap(parent.expression)
  const owner = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : ""
  return REFLECTORS.has(owner)
}

const rebindsThis = (node: ts.Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isClassLike(node) ||
  (ts.isObjectLiteralElement(node) && (ts.isMethodDeclaration(node) || ts.isAccessor(node)))

/** Records or refuses each use of a member below `node`. `own` is false once `this` is rebound. */
function visitUses(node: ts.Node, own: boolean, members: ReadonlyMap<string, Member>): void {
  const refuse = (name: string) => {
    const member = members.get(name)
    if (member) member.doubt ??= NameDoubt.use
  }
  if (ts.isStringLiteralLike(node)) refuse(node.text)
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ?? node.name
    if (ts.isIdentifier(key)) refuse(key.text)
  }
  if (reflectsThis(node)) for (const name of members.keys()) reflect(members.get(name)!)
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    const member = members.get(node.name.text)
    const direct = own && node.expression.kind === ts.SyntaxKind.ThisKeyword
    if (member && !direct) member.doubt ??= NameDoubt.use
    if (member) recordUse(member, node.name)
  }
  const keeps = own && !rebindsThis(node)
  ts.forEachChild(node, (child) => visitUses(child, keeps, members))
}

function reflect(member: Member): void {
  member.doubt ??= NameDoubt.reflected
}

function recordUse(member: Member, name: ts.Identifier): void {
  member.uses++
  member.edits.push({ start: name.getStart(), end: name.end, text: "" })
}

/** Renames a parameter property's binding with it, so both keep sharing one declaration. */
function renameParameter(member: Member, constructor: ts.ConstructorDeclaration): void {
  const rename = (node: ts.Identifier, key = "") =>
    member.edits.push({ start: node.getStart(), end: node.end, text: key })
  const visit = (node: ts.Node, parent: ts.Node): void => {
    if (ts.isTypeNode(node)) return
    if (!ts.isIdentifier(node) || node.text !== member.name)
      return ts.forEachChild(node, (child) => visit(child, node))
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return
    if (ts.isShorthandPropertyAssignment(parent)) return void rename(node, `${node.text}: `)
    const named = ts.isObjectLiteralElement(parent) || ts.isClassElement(parent)
    if (named && parent.name === node) return
    const declares =
      (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || isFunction(parent)) &&
      parent.name === node
    const shadows = ts.isParameter(parent) && parent.parent !== constructor && parent.name === node
    if (declares || shadows) member.doubt ??= NameDoubt.use
    rename(node)
  }
  for (const child of constructor.parameters) visit(child, constructor)
  if (constructor.body) visit(constructor.body, constructor)
}

const isFunction = (node: ts.Node): node is ts.FunctionExpression | ts.FunctionDeclaration =>
  ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)

function classMembers(node: ts.ClassLikeDeclaration): Member[] {
  const members = collectMembers(node)
  if (members.size === 0) return []
  const extending = node.heritageClauses?.some(
    ({ token }) => token === ts.SyntaxKind.ExtendsKeyword,
  )
  for (const member of members.values()) if (extending) member.doubt = NameDoubt.extends
  // Each element's own function, if it has one, binds `this` to the class.
  for (const element of node.members)
    ts.forEachChild(element, (child) => visitUses(child, true, members))
  for (const member of members.values())
    if (member.constructor && !member.doubt) renameParameter(member, member.constructor)
  return Array.from(members.values())
}

export interface PrivateNames {
  readonly edits: TextEdit[]
  /** Original names by the short name that replaced them. Short names are unique in a file. */
  readonly names: Readonly<Record<string, string>>
  readonly left: readonly NameDoubt[]
}

export function privateNames(file: ts.SourceFile): PrivateNames {
  const members: Member[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) members.push(...classMembers(node))
    ts.forEachChild(node, visit)
  }
  visit(file)
  const renamed = members.filter((member) => !member.doubt)
  renamed.sort((a, b) => b.uses - a.uses || (a.name < b.name ? -1 : 1))
  const names: Record<string, string> = {}
  const edits = renamed.flatMap((member, index) => {
    const short = shortName(index)
    names[short] = member.name
    return member.edits.map((edit) => ({ ...edit, text: edit.text + short }))
  })
  const left = members.map((member) => member.doubt).filter((doubt) => doubt !== undefined)
  return { edits, names, left }
}

/** A short name the source already spells could collide with a renamed member. */
export function refuseShortNames(file: ts.SourceFile, path: string): void {
  const visit = (node: ts.Node): void => {
    const name = ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : ""
    if (SHORT_NAME.test(name))
      throw new Error(`${path} already uses the name ${name}, which shortened private names need`)
    ts.forEachChild(node, visit)
  }
  visit(file)
}
