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

export function rewriteAccesses(text: string): string {
  /** `a[i](…)` needs its `this`, and `a?.[i]` may not go on to `i`. */
  const kept = new Set<Any>()

  const keepSpine = (chain: Any): void => {
    for (
      let at = chain.expression as Any | undefined;
      at;
      at = (at.object ?? at.callee) as Any | undefined
    )
      kept.add(at)
  }
  const keepTargets = (pattern: Any): void => {
    for (const child of childrenOf(pattern)) {
      if (elementOf(child))
        throw new Error(`Cannot rewrite ${text.slice(pattern.start, pattern.end)}`)
    }
  }
  const prepare = (node: Any): void => {
    if (node.type === "ChainExpression") keepSpine(node)
    if (node.type === "CallExpression") kept.add(node.callee as Any)
    if (node.type === "TaggedTemplateExpression") kept.add(node.tag as Any)
    if (node.type === "UnaryExpression" && node.operator === "delete")
      kept.add(node.argument as Any)
    if (PATTERNS.has(node.type)) keepTargets(node)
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
    if (LOGICAL.has(operator)) throw new Error(`Cannot rewrite ${text.slice(node.start, node.end)}`)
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
    return element && `$get(${pair(element)})`
  }
  const render = (node: Any): string => {
    prepare(node)
    const changed = special(node)
    if (changed !== undefined) return changed
    let out = ""
    let at = node.start
    for (const child of childrenOf(node)) {
      // `{ a }` names one place twice.
      if (child.start < at) continue
      out += text.slice(at, child.start) + render(child)
      at = child.end
    }
    return out + text.slice(at, node.end)
  }
  const tree = parse(text, { ecmaVersion: "latest", sourceType: "script" }) as unknown as Any
  // Comments may stand before the first statement and after the last one.
  return text.slice(0, tree.start) + render(tree) + text.slice(tree.end)
}
