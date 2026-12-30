/**
 * Turns every `a[i]` of a program into a call, so that plain accesses to shared memory are steps too. Which arrays are
 * shared is only known when the call runs.
 */
import { type Node, parse } from "acorn"

type Any = Node & Record<string, unknown>
interface Element extends Node {
  readonly object: Any
  readonly property: Any
}
const LOGICAL = new Set(["&&=", "||="])
const PATTERNS = new Set(["ArrayPattern", "ObjectPattern", "RestElement"])

const isNode = (value: unknown): value is Any =>
  typeof value === "object" && value !== null && typeof (value as Partial<Any>).type === "string"

function childrenOf(node: Any): Any[] {
  const children: Any[] = []
  for (const value of Object.values(node)) {
    if (isNode(value)) children.push(value)
    else if (Array.isArray(value)) children.push(...value.filter(isNode))
  }
  return children.toSorted((a, b) => a.start - b.start)
}
function elementOf(node: unknown): Element | undefined {
  if (!isNode(node) || node.type !== "MemberExpression" || !node.computed) return undefined
  const { object, property } = node as unknown as Element
  if (object.type === "Super") return undefined
  return property.type === "Literal" && typeof property.value === "string"
    ? undefined
    : (node as unknown as Element)
}

interface Link {
  readonly node: Any
  readonly isCalled: boolean
}
/** From the last link of `a.b(c)?.[d]` to the first one. */
function spineOf(last: Any): readonly Link[] {
  const links: Link[] = []
  let isCalled = false
  for (
    let node: Any | undefined = last;
    node;
    node = (node.object ?? node.callee) as Any | undefined
  ) {
    links.push({ node, isCalled })
    isCalled = node.type === "CallExpression"
  }
  return links
}

export function rewriteAccesses(text: string): string {
  /** `a[i](…)` needs its `this`. */
  const kept = new Set<Any>()
  /** `a?.[i]`, which may not go on to `i`. */
  const optional = new Set<Any>()

  const cannot = (node: Any): never => {
    throw new Error(`Cannot rewrite ${text.slice(node.start, node.end)}`)
  }
  /** What stands before the first `?.` is reached in any case. After that only the last one can be an element. */
  const prepareChain = (chain: Any): void => {
    let isReached = true
    for (const { node, isCalled } of spineOf(chain.expression as Any).toReversed()) {
      isReached &&= node.optional !== true
      if (isReached || isCalled || !elementOf(node)) continue
      if (node !== chain.expression) cannot(chain)
      const member = node.object as Any
      if (
        !node.optional &&
        !(member.optional && member.type === "MemberExpression" && !member.computed)
      )
        cannot(chain)
      optional.add(node)
    }
  }
  /** `{ [i]: x }` and `{ 5: x }` read an element too. */
  const isElementKey = ({ type, computed, key }: Any): boolean => {
    if (type !== "Property") return false
    const { type: kind, value } = key as Any
    return kind === "Literal" ? typeof value !== "string" : computed === true
  }
  const checkPattern = (pattern: Any): void => {
    for (const child of childrenOf(pattern))
      if (elementOf(child) || isElementKey(child)) cannot(pattern)
  }
  /** `delete a?.[i]` and `(a?.[i])(x)` mean the element itself and not its value. */
  const checkTarget = (target: Any): void => {
    if (target.type === "ChainExpression" && elementOf(target.expression)) cannot(target)
  }
  const prepare = (node: Any): void => {
    if (node.type === "ChainExpression") prepareChain(node)
    if (node.type === "CallExpression") checkTarget(node.callee as Any)
    if (node.type === "UnaryExpression" && node.operator === "delete")
      checkTarget(node.argument as Any)
    if (node.type === "CallExpression") kept.add(node.callee as Any)
    if (node.type === "TaggedTemplateExpression") kept.add(node.tag as Any)
    if (node.type === "UnaryExpression" && node.operator === "delete")
      kept.add(node.argument as Any)
    if (PATTERNS.has(node.type)) checkPattern(node)
    if ((node.type === "ForOfStatement" || node.type === "ForInStatement") && elementOf(node.left))
      throw new Error("Cannot rewrite a loop into an element")
  }
  const pair = ({ object, property }: Element): string =>
    `(${render(object)}), (${render(property)})`

  const assignment = (node: Any): string | undefined => {
    const target = elementOf(node.left)
    if (!target) return undefined
    const operator = node.operator as string
    const right = render(node.right as Any)
    if (operator === "=") return `$set(${pair(target)}, (${right}))`
    if (operator === "??=") return `$default(${pair(target)}, () => (${right}))`
    if (LOGICAL.has(operator)) cannot(node)
    return `$change(${pair(target)}, ($old) => $old ${operator.slice(0, -1)} (${right}))`
  }
  const special = (node: Any): string | undefined => {
    if (node.type === "AssignmentExpression") return assignment(node)
    if (node.type === "UpdateExpression") {
      const target = elementOf(node.argument)
      return (
        target &&
        `$step(${pair(target)}, ${node.operator === "++" ? 1 : -1}, ${String(node.prefix)})`
      )
    }
    const element = kept.has(node) ? undefined : elementOf(node)
    if (element && optional.has(node) && !node.optional) {
      const member = element.object
      const before = render(member.object as Any)
      const field = render(member.property as Any)
      return `$maybe((${before}), () => (${render(element.property)}), ($base) => $base.${field})`
    }
    if (element && optional.has(node))
      return `$maybe((${render(element.object)}), () => (${render(element.property)}))`
    return element && `$get(${pair(element)})`
  }
  const render = (node: Any): string => {
    prepare(node)
    const changed = special(node)
    if (changed !== undefined) return changed
    let out = ""
    let at = node.start
    // `{ a }` and `{ a = b }` have the name twice, at the same place.
    for (const child of node.shorthand === true ? [node.value as Any] : childrenOf(node)) {
      out += text.slice(at, child.start) + render(child)
      at = child.end
    }
    return out + text.slice(at, node.end)
  }
  const tree = parse(text, { ecmaVersion: "latest", sourceType: "script" }) as unknown as Any
  // Comments may stand before the first statement and after the last one.
  return text.slice(0, tree.start) + render(tree) + text.slice(tree.end)
}
