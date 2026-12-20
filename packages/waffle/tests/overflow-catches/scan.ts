// Finds every `catch` in a guest Worker's code that could keep a stack overflow from leaving its
// import. See docs/host-abi.md#stack-overflow.
import { readFile } from "node:fs/promises"
import { relative, resolve } from "node:path"
import ast from "typescript-api"
import { waivedCatches, type WaivedCatch } from "./waivers.ts"

export interface OverflowCatch {
  readonly file: string
  readonly line: number
  /** The named functions around it, outermost first. */
  readonly scope: string
}

/**
 * What the scan takes for granted about a function that is given the error. `OVERFLOW` is true for a
 * stack overflow; `SAME` returns what a `throw` needs to let the guest end.
 * Everything else the scan reads from the functions' own code.
 */
const Given = { OVERFLOW: "overflow", SAME: "same" } as const
const given: ReadonlyMap<string, (typeof Given)[keyof typeof Given]> = new Map([
  ["isStackExhaustion", Given.OVERFLOW],
  ["exitReason", Given.SAME],
  ["leave", Given.SAME],
  ["reason", Given.SAME],
])

/** Functions that ask whether their first argument is an instance of their second one. */
const instanceChecks: ReadonlySet<string> = new Set(["isInstance", "errorInstance"])
/**
 * The engines' own classes that a stack overflow is never an instance of. The runtime's own classes
 * count too. Nothing is taken for granted about any other name: it can be a `RangeError`, which
 * JavaScriptCore and V8 throw, or an `InternalError`, which SpiderMonkey throws. An overflow also
 * looks like a failed allocation, so nothing is taken for granted about `isFailedAllocation` either.
 */
const otherClasses: ReadonlySet<string> = new Set(["DOMException", "TypeError"])

/** What a piece of code does with a stack overflow. */
const Path = { LEAVES: "leaves", STAYS: "stays", GOES_ON: "goes on" } as const
type Path = (typeof Path)[keyof typeof Path]

/** An arrow function's bare expression counts as the statement that returns it. */
const statementsOf = (body: ast.ConciseBody): readonly ast.Statement[] =>
  ast.isBlock(body) ? body.statements : [ast.factory.createReturnStatement(body)]

const textOf = (node: ast.Node): string => (ast.isIdentifier(node) ? node.text : node.getText())

interface StudyCandidate {
  readonly at: string
  readonly declared: readonly DeclaredFunction[]
  readonly index: number
  readonly canAnswer: boolean
}

/** What the guest Worker's functions do with an argument that is a stack overflow. */
class Functions {
  /** `name` and parameter number of every function that always throws such an argument again. */
  readonly throwing = new Set<string>()
  /** What a function that only returns a condition answers for such an argument. */
  readonly answers = new Map<string, boolean>()
  readonly #classes = new Set<string>()
  readonly #declared = new Map<string, DeclaredFunction[]>()
  readonly #renamed = new Map<string, string>()
  readonly #candidates: StudyCandidate[] = []

  constructor(sources: readonly ast.SourceFile[]) {
    for (const source of sources) this.#collect(source)
    this.#prepareCandidates()
    while (this.#learn());
  }

  #collect(source: ast.SourceFile): void {
    const { classes, declared, renamedExports } = factsOf(source)
    for (const name of classes) this.#classes.add(name)
    for (const [name, original] of renamedExports) this.#renamed.set(name, original)
    for (const entry of declared) {
      const list = this.#declared.get(entry.name)
      if (list) list.push(entry)
      else this.#declared.set(entry.name, [entry])
    }
  }

  #prepareCandidates(): void {
    for (const [name, declared] of this.#declared) {
      if (!declared.every((entry) => entry.hasRelevantOp)) continue
      const most = Math.min(...declared.map((entry) => entry.paramNames.length))
      for (let index = 0; index < most; index++) {
        if (!declared.every((entry) => entry.identifiers.has(entry.paramNames[index]!))) continue
        this.#candidates.push({
          at: key(name, index),
          declared,
          index,
          canAnswer: declared.every((entry) => entry.singleReturn !== undefined),
        })
      }
    }
  }

  declaredName(name: string): string {
    return this.#renamed.get(name) ?? name
  }

  /** Whether `name` is a class that a stack overflow is never an instance of. */
  isOtherClass(name: string): boolean {
    return otherClasses.has(name) || this.#classes.has(name)
  }

  /** One round over every function. A function can call another one that an earlier round learned. */
  #learn(): boolean {
    const before = this.throwing.size + this.answers.size
    for (const candidate of this.#candidates) this.#study(candidate)
    return this.throwing.size + this.answers.size > before
  }

  /** Functions that share a name count only when they all do the same. */
  #study({ at, declared, index, canAnswer }: StudyCandidate): void {
    const needThrow = !this.throwing.has(at)
    const needAnswer = canAnswer && !this.answers.has(at)
    if (!needThrow && !needAnswer) return
    if (needThrow && this.#allLeave(declared, index)) this.throwing.add(at)
    if (!needAnswer) return
    const answer = this.#commonAnswer(declared, index)
    if (answer !== undefined) this.answers.set(at, answer)
  }

  #allLeave(declared: readonly DeclaredFunction[], index: number): boolean {
    return declared.every(
      (entry) =>
        new ErrorReader(entry.paramNames[index], this).read(entry.statements) === Path.LEAVES,
    )
  }

  #commonAnswer(declared: readonly DeclaredFunction[], index: number): boolean | undefined {
    let common: boolean | undefined
    for (const entry of declared) {
      const value = new ErrorReader(entry.paramNames[index], this).condition(entry.singleReturn!)
      if (value === undefined) return undefined
      if (common === undefined) common = value
      else if (common !== value) return undefined
    }
    return common
  }
}

/** `node` as a function with a name of its own: declared, a method, or `const name = () => {…}`. */
function namedFunction(
  node: ast.Node,
): { readonly name: string; readonly run: ast.FunctionLikeDeclaration } | undefined {
  if (ast.isFunctionDeclaration(node) || ast.isMethodDeclaration(node))
    return node.name && { name: textOf(node.name), run: node }
  if (!ast.isVariableDeclaration(node) || !node.initializer) return undefined
  return ast.isArrowFunction(node.initializer)
    ? { name: textOf(node.name), run: node.initializer }
    : undefined
}

interface DeclaredFunction {
  readonly name: string
  readonly paramNames: readonly string[]
  readonly statements: readonly ast.Statement[]
  readonly singleReturn: ast.Expression | undefined
  readonly identifiers: ReadonlySet<string>
  readonly hasRelevantOp: boolean
}

function collectBodyHints(
  node: ast.Node,
  identifiers: Set<string>,
  state: { hasRelevantOp: boolean },
): void {
  if (ast.isIdentifier(node)) identifiers.add(node.text)
  if (
    ast.isThrowStatement(node) ||
    ast.isCallExpression(node) ||
    (ast.isBinaryExpression(node) && node.operatorToken.kind === ast.SyntaxKind.InstanceOfKeyword)
  )
    state.hasRelevantOp = true
  ast.forEachChild(node, (child) => collectBodyHints(child, identifiers, state))
}

function describeDeclared(name: string, run: ast.FunctionLikeDeclaration): DeclaredFunction {
  const statements = statementsOf(run.body!)
  const only = statements.length === 1 ? statements[0] : undefined
  const singleReturn = only && ast.isReturnStatement(only) ? only.expression : undefined
  const identifiers = new Set<string>()
  const state = { hasRelevantOp: false }
  collectBodyHints(run.body!, identifiers, state)
  return {
    name,
    paramNames: run.parameters.map((param) => textOf(param.name)),
    statements,
    singleReturn,
    identifiers,
    hasRelevantOp: state.hasRelevantOp,
  }
}

/** What the scan needs to know of one file. */
interface FileFacts {
  readonly classes: string[]
  readonly declared: DeclaredFunction[]
  /** The declared name behind each `export { name as other } from "…"`. */
  readonly renamedExports: Map<string, string>
  readonly renamedImports: Map<string, string>
  readonly catches: ast.CatchClause[]
}
const knownFacts = new WeakMap<ast.SourceFile, FileFacts>()

function factsOf(source: ast.SourceFile): FileFacts {
  const known = knownFacts.get(source)
  if (known) return known
  const facts: FileFacts = {
    classes: [],
    declared: [],
    renamedExports: new Map(),
    renamedImports: new Map(),
    catches: [],
  }
  collectFacts(source, facts)
  knownFacts.set(source, facts)
  return facts
}

function collectFacts(node: ast.Node, facts: FileFacts): void {
  if (ast.isCatchClause(node)) facts.catches.push(node)
  if (ast.isClassDeclaration(node) && node.name) facts.classes.push(node.name.text)
  if (ast.isExportSpecifier(node) && node.propertyName)
    facts.renamedExports.set(node.name.text, node.propertyName.text)
  if (ast.isImportSpecifier(node) && node.propertyName)
    facts.renamedImports.set(node.name.text, node.propertyName.text)
  const declared = namedFunction(node)
  if (declared?.run.body) facts.declared.push(describeDeclared(declared.name, declared.run))
  ast.forEachChild(node, (child) => collectFacts(child, facts))
}

const key = (name: string, index: number) => `${name}/${index}`

/** The name a function was declared with, also where an import renamed it. */
function calledName(node: ast.CallExpression): string {
  const { expression } = node
  if (ast.isIdentifier(expression)) {
    const { text } = expression
    return factsOf(node.getSourceFile()).renamedImports.get(text) ?? text
  }
  return ast.isPropertyAccessExpression(expression) ? expression.name.text : ""
}

/** Statements that run and go on to the next one, unless something in them throws. */
const goesOn = (node: ast.Statement): boolean =>
  ast.isExpressionStatement(node) ||
  ast.isVariableStatement(node) ||
  ast.isFunctionDeclaration(node) ||
  ast.isEmptyStatement(node)

const isAssignment = ({ operatorToken }: ast.BinaryExpression): boolean =>
  operatorToken.kind >= ast.SyntaxKind.FirstAssignment &&
  operatorToken.kind <= ast.SyntaxKind.LastAssignment

/** Operators that run their right side only for some values of the left one. */
const shortCircuits: ReadonlySet<ast.SyntaxKind> = new Set([
  ast.SyntaxKind.AmpersandAmpersandToken,
  ast.SyntaxKind.BarBarToken,
  ast.SyntaxKind.QuestionQuestionToken,
  ast.SyntaxKind.AmpersandAmpersandEqualsToken,
  ast.SyntaxKind.BarBarEqualsToken,
  ast.SyntaxKind.QuestionQuestionEqualsToken,
])

/** What `node` gives a value to, if it is a declaration, an assignment or a loop over values. */
function assignmentTarget(node: ast.Node): ast.Node | undefined {
  if (ast.isVariableDeclaration(node) || ast.isBindingElement(node)) return node.name
  if (ast.isForOfStatement(node) || ast.isForInStatement(node)) return node.initializer
  return ast.isBinaryExpression(node) && isAssignment(node) ? node.left : undefined
}

/** Whether giving a value to `node` gives one to `name`, which can be part of a pattern. */
function assigns(node: ast.Node, name: string): boolean {
  if (textOf(node) === name) return true
  if (!ast.isArrayLiteralExpression(node) && !ast.isObjectLiteralExpression(node)) return false
  return mentions(node, name)
}

const mentions = (node: ast.Node, name: string): boolean =>
  (ast.isIdentifier(node) && node.text === name) ||
  (ast.forEachChild(node, (child) => mentions(child, name) || undefined) ?? false)

/** Reads code as if the variable `error` held a stack overflow. */
class ErrorReader {
  readonly #errors = new Set<string>()
  readonly #known = new Map<string, boolean>()

  constructor(
    private readonly error: string | undefined,
    private readonly functions: Functions,
  ) {
    if (error !== undefined) this.#errors.add(error)
  }

  /** The whole body that has the error. */
  read(statements: readonly ast.Statement[]): Path {
    const path = this.block(statements)
    const { error } = this
    if (path !== Path.LEAVES || error === undefined) return path
    return statements.some((statement) => this.#replaces(statement, error)) ? Path.STAYS : path
  }

  /** Whether `node` gives the name `error` to something else. */
  #replaces(node: ast.Node, error: string): boolean {
    const target = assignmentTarget(node)
    if (target && assigns(target, error)) return true
    return ast.forEachChild(node, (child) => this.#replaces(child, error) || undefined) ?? false
  }

  block(statements: readonly ast.Statement[]): Path {
    for (const statement of statements) {
      const path = this.#statement(statement)
      if (path !== Path.GOES_ON) return path
    }
    return Path.GOES_ON
  }

  #statement(node: ast.Statement): Path {
    if (ast.isThrowStatement(node))
      return this.#isSame(node.expression) || this.#passes(node.expression)
        ? Path.LEAVES
        : Path.STAYS
    if (ast.isBlock(node)) return this.block(node.statements)
    if (ast.isIfStatement(node)) return this.#branch(node)
    if (ast.isReturnStatement(node))
      return node.expression && this.#passes(node.expression) ? Path.LEAVES : Path.STAYS
    if (ast.isTryStatement(node)) return this.#attempt(node)
    if (ast.isIterationStatement(node, false)) return this.#loop(node)
    // A statement that is not known here could do anything, so it counts as one that keeps the error.
    if (!goesOn(node)) return Path.STAYS
    if (ast.isVariableStatement(node)) this.#remember(node.declarationList)
    return this.#passes(node) ? Path.LEAVES : Path.GOES_ON
  }

  #remember(list: ast.VariableDeclarationList): void {
    if (!(list.flags & ast.NodeFlags.Const)) return
    for (const { name, initializer } of list.declarations) {
      if (!initializer) continue
      const binding = textOf(name)
      if (this.#isSame(initializer)) this.#errors.add(binding)
      const value = this.condition(initializer)
      if (value !== undefined) this.#known.set(binding, value)
    }
  }

  /** A loop can run no round at all, so it never counts as one that lets the error out. */
  #loop(node: ast.IterationStatement): Path {
    return this.#statement(node.statement) === Path.STAYS ? Path.STAYS : Path.GOES_ON
  }

  #branch(node: ast.IfStatement): Path {
    const condition = this.condition(node.expression)
    const then = condition === false ? Path.GOES_ON : this.#statement(node.thenStatement)
    if (condition === true) return then
    const otherwise = node.elseStatement ? this.#statement(node.elseStatement) : Path.GOES_ON
    if (condition === false || then === otherwise) return otherwise
    return then === Path.STAYS || otherwise === Path.STAYS ? Path.STAYS : Path.GOES_ON
  }

  #attempt(node: ast.TryStatement): Path {
    const last = node.finallyBlock ? this.block(node.finallyBlock.statements) : Path.GOES_ON
    if (last !== Path.GOES_ON) return last
    const first = this.block(node.tryBlock.statements)
    if (first !== Path.LEAVES || !node.catchClause) return first
    return catchPath(node.catchClause, this.functions)
  }

  /** Whether `node` is the error, or what to throw in its place. */
  #isSame(node: ast.Expression): boolean {
    if (ast.isIdentifier(node)) return this.#errors.has(node.text)
    if (ast.isConditionalExpression(node))
      return this.#choose(node, (branch) => this.#isSame(branch))
    return ast.isCallExpression(node) && this.#givenTo(node, Given.SAME)
  }

  #choose(node: ast.ConditionalExpression, holds: (branch: ast.Expression) => boolean): boolean {
    const condition = this.condition(node.condition)
    if (condition === true) return holds(node.whenTrue)
    if (condition === false) return holds(node.whenFalse)
    return holds(node.whenTrue) && holds(node.whenFalse)
  }

  /** Whether running `node` gives the error to a function that throws it again. */
  #passes(node: ast.Node): boolean {
    if (ast.isFunctionLike(node)) return false
    if (ast.isConditionalExpression(node))
      return this.#choose(node, (branch) => this.#passes(branch))
    if (ast.isBinaryExpression(node) && shortCircuits.has(node.operatorToken.kind))
      return this.#passes(node.left)
    // `a?.b(error)` calls nothing when there is no `a`.
    if (ast.isCallChain(node)) return this.#passes(node.expression)
    if (
      ast.isCallExpression(node) &&
      this.#argumentKeys(node).some((at) => this.functions.throwing.has(at))
    )
      return true
    return ast.forEachChild(node, (child) => this.#passes(child) || undefined) ?? false
  }

  #argumentKeys(node: ast.CallExpression): string[] {
    return node.arguments.flatMap((argument, index) =>
      ast.isIdentifier(argument) && this.#errors.has(argument.text)
        ? [key(this.functions.declaredName(calledName(node)), index)]
        : [],
    )
  }

  #givenTo(node: ast.CallExpression, answer: (typeof Given)[keyof typeof Given]): boolean {
    return given.get(calledName(node)) === answer && this.#argumentKeys(node).length > 0
  }

  /** The condition's value for a stack overflow; undefined when something else decides it. */
  condition(node: ast.Expression): boolean | undefined {
    if (ast.isParenthesizedExpression(node)) return this.condition(node.expression)
    if (ast.isIdentifier(node)) return this.#known.get(node.text)
    if (ast.isPrefixUnaryExpression(node) && node.operator === ast.SyntaxKind.ExclamationToken) {
      const value = this.condition(node.operand)
      return value === undefined ? undefined : !value
    }
    if (ast.isCallExpression(node)) return this.#answer(node)
    return ast.isBinaryExpression(node) ? this.#binary(node) : undefined
  }

  #answer(node: ast.CallExpression): boolean | undefined {
    if (this.#givenTo(node, Given.OVERFLOW)) return true
    if (instanceChecks.has(calledName(node)))
      return this.#instance(node.arguments[0]!, node.arguments[1]!)
    for (const at of this.#argumentKeys(node)) {
      const answer = this.functions.answers.get(at)
      if (answer !== undefined) return answer
    }
    return undefined
  }

  /** Whether `value` is an instance of `type`: never when it holds the error and `type` cannot. */
  #instance(value: ast.Expression, type: ast.Expression): boolean | undefined {
    return this.functions.isOtherClass(textOf(type)) && this.#isSame(value) ? false : undefined
  }

  #binary(node: ast.BinaryExpression): boolean | undefined {
    const { kind } = node.operatorToken
    if (kind === ast.SyntaxKind.InstanceOfKeyword) return this.#instance(node.left, node.right)
    const decides = kind === ast.SyntaxKind.BarBarToken
    if (!decides && kind !== ast.SyntaxKind.AmpersandAmpersandToken) return undefined
    const left = this.condition(node.left)
    const right = this.condition(node.right)
    if (left === decides || right === decides) return decides
    return left === undefined || right === undefined ? undefined : !decides
  }
}

function catchPath(node: ast.CatchClause, functions: Functions): Path {
  const name = node.variableDeclaration ? textOf(node.variableDeclaration.name) : undefined
  const reader = new ErrorReader(name, functions)
  return reader.read(node.block.statements)
}

function scopeName(node: ast.Node): string | undefined {
  if (ast.isConstructorDeclaration(node)) return "constructor"
  const named =
    ast.isFunctionLike(node) ||
    ast.isClassLike(node) ||
    ast.isVariableDeclaration(node) ||
    ast.isPropertyAssignment(node)
  return named && node.name ? textOf(node.name) : undefined
}

function scopeOf(node: ast.Node): string {
  const names: string[] = []
  for (let at = node.parent; at; at = at.parent) {
    const name = scopeName(at)
    if (name !== undefined) names.push(name)
  }
  return names.toReversed().join(".")
}

export const parseSource = (file: string, text: string): ast.SourceFile =>
  ast.createSourceFile(file, text, ast.ScriptTarget.Latest, true)

/** Every `catch` in `sources` that can keep a stack overflow. */
export function catchesKeepingOverflow(sources: readonly ast.SourceFile[]): OverflowCatch[] {
  const functions = new Functions(sources)
  return sources.flatMap((source) =>
    factsOf(source)
      .catches.filter((node) => catchPath(node, functions) !== Path.LEAVES)
      .map((node) => ({
        file: source.fileName,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        scope: scopeOf(node),
      })),
  )
}

const root = resolve(import.meta.dir, "../..")

/** The runtime's own modules that a guest Worker can load, without what only types name. */
async function guestWorkerModules(): Promise<string[]> {
  const built = await Bun.build({
    entrypoints: [resolve(root, "browser/preview1-worker.ts")],
    target: "browser",
    splitting: true,
    metafile: true,
  })
  if (!built.success) throw new AggregateError(built.logs, "the guest Worker did not build")
  return Object.keys(built.metafile!.inputs)
    .map((input) => relative(root, resolve(input)))
    .filter((input) => !input.startsWith(".."))
    .toSorted()
}

export async function guestWorkerSources(): Promise<ast.SourceFile[]> {
  const modules = await guestWorkerModules()
  return Promise.all(
    modules.map(async (file) => parseSource(file, await readFile(resolve(root, file), "utf8"))),
  )
}

export interface OverflowReport {
  /** Catches that can keep an overflow and have no waiver. */
  readonly kept: OverflowCatch[]
  /** Waivers that no longer match the code. */
  readonly stale: WaivedCatch[]
}

export function reportOverflowCatches(sources: readonly ast.SourceFile[]): OverflowReport {
  const found = catchesKeepingOverflow(sources)
  const waivedHere = (waiver: WaivedCatch) =>
    found.filter((entry) => entry.file === waiver.file && entry.scope === waiver.scope)
  const exact = waivedCatches.filter((waiver) => waivedHere(waiver).length === waiver.count)
  const covered = new Set(exact.flatMap(waivedHere))
  return {
    kept: found.filter((entry) => !covered.has(entry)),
    stale: waivedCatches.filter((waiver) => !exact.includes(waiver)),
  }
}
