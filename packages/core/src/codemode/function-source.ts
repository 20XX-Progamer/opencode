export * as CodeModeFunctionSource from "./function-source.js"

import type { CodeMode } from "@opencode/codemode"

// The parts of an ESTree node this reads. A Script's syntax tree crosses as acorn's types, which Core doesn't depend on.
type Node = {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly loc?: { readonly start: { readonly line: number; readonly column: number } }
  readonly [key: string]: unknown
}

/** Where tools take code, by the path a program calls each at: `automation.create` → `[["action", "code"]]`. */
export type Fields = ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>>

/**
 * Replaces each inline function a program writes where a tool takes code, as in
 * `tools.automation.create({ action: { code: async (input) => { ... } } })`, with a template literal holding the function's
 * source, since a function can't cross to a tool. The literal keeps the source's lines, so later lines keep their
 * numbers. `code` is undefined when there is nothing to replace. Fails when such a function uses a variable of the
 * surrounding program: the tool keeps only the source and runs it later on its own.
 */
export function inline(
  code: string,
  ast: unknown,
  fields: Fields,
): { readonly ok: true; readonly code: string | undefined } | { readonly ok: false; readonly error: CodeMode.Diagnostic } {
  const program = ast as Node
  const found = nodes(program).flatMap((node) => {
    if (node.type !== "CallExpression") return []
    const path = toolPath(node.callee)
    const paths = path === undefined ? undefined : fields.get(path)
    const input = (node.arguments as ReadonlyArray<Node>)[0]
    if (paths === undefined || input === undefined) return []
    return paths.flatMap((field) => {
      const value = field.reduce<Node | undefined>((at, key) => (at === undefined ? undefined : property(at, key)), input)
      return value !== undefined && (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression")
        ? [{ fn: value, tool: path!, field: field.join(".") }]
        : []
    })
  })
  if (found.length === 0) return { ok: true, code: undefined }
  const declared = declarations(program)
  for (const item of found) {
    const inside = (at: number) => at >= item.fn.start && at < item.fn.end
    const own = new Set(declared.filter((d) => inside(d.at)).map((d) => d.name))
    const outer = new Set(declared.filter((d) => !inside(d.at)).map((d) => d.name))
    const used = references(item.fn).find((id) => outer.has(String(id.name)) && !own.has(String(id.name)))
    if (used === undefined) continue
    const location = used.loc ? { line: used.loc.start.line, column: used.loc.start.column + 1 } : undefined
    return {
      ok: false,
      error: {
        kind: "UnsupportedSyntax",
        message: `The function given as ${item.field} to tools.${item.tool} uses \`${String(used.name)}\` from the surrounding script. The tool keeps only the function's source and runs it later on its own, so it can use its input, its own variables and globals like tools, but nothing else from this script.`,
        ...(location ? { location } : {}),
      },
    }
  }
  const rewritten = found
    .map((item) => item.fn)
    .toSorted((a, b) => b.start - a.start)
    .reduce((text, fn) => text.slice(0, fn.start) + template(text.slice(fn.start, fn.end)) + text.slice(fn.end), code)
  return { ok: true, code: rewritten }
}

const template = (source: string) => "`" + source.replace(/\\|`|\$\{/g, (match) => "\\" + match) + "`"

/** `tools.a.b` or `tools["a"].b` called directly, as `a.b`. */
function toolPath(callee: unknown): string | undefined {
  const segments: Array<string> = []
  let at = callee as Node | undefined
  while (at?.type === "MemberExpression") {
    const key = at.property as Node
    const name = at.computed ? (key.type === "Literal" && typeof key.value === "string" ? key.value : undefined) : key.name
    if (typeof name !== "string") return undefined
    segments.unshift(name)
    at = at.object as Node
  }
  return at?.type === "Identifier" && at.name === "tools" && segments.length > 0 ? segments.join(".") : undefined
}

/** The value an object literal gives `key`; a later property wins, as at run time. */
function property(node: Node, key: string) {
  if (node.type !== "ObjectExpression") return undefined
  return (node.properties as ReadonlyArray<Node>)
    .filter((p) => p.type === "Property" && !p.computed && propertyName(p.key as Node) === key)
    .map((p) => p.value as Node)
    .at(-1)
}

const propertyName = (key: Node) => (key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : undefined)

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string"
}

function children(node: Node): Array<Node> {
  return Object.entries(node).flatMap(([key, value]) =>
    key === "loc" ? [] : Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [],
  )
}

function nodes(root: Node): Array<Node> {
  return [root, ...children(root).flatMap(nodes)]
}

/** Every name a declaration, parameter or catch clause binds, with where it's bound. */
function declarations(root: Node) {
  return nodes(root).flatMap((node) => {
    if (node.type === "VariableDeclarator") return names(node.id)
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
      return [...names(node.id), ...(node.type === "FunctionDeclaration" ? (node.params as Array<Node>).flatMap(names) : [])]
    if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression")
      return [...names(node.id), ...(node.params as Array<Node>).flatMap(names)]
    if (node.type === "CatchClause") return names(node.param)
    if (node.type === "ImportSpecifier" || node.type === "ImportDefaultSpecifier" || node.type === "ImportNamespaceSpecifier")
      return names(node.local)
    return []
  })
}

function names(pattern: unknown): Array<{ readonly name: string; readonly at: number }> {
  if (!isNode(pattern)) return []
  if (pattern.type === "Identifier") return [{ name: String(pattern.name), at: pattern.start }]
  if (pattern.type === "ObjectPattern")
    return (pattern.properties as Array<Node>).flatMap((p) => names(p.type === "RestElement" ? p.argument : p.value))
  if (pattern.type === "ArrayPattern") return (pattern.elements as Array<unknown>).flatMap(names)
  if (pattern.type === "RestElement") return names(pattern.argument)
  if (pattern.type === "AssignmentPattern") return names(pattern.left)
  return []
}

/** Identifiers that read a variable: not property names, member names or labels. */
function references(root: Node): Array<Node> {
  const visit = (node: Node): Array<Node> =>
    node.type === "Identifier"
      ? [node]
      : children(node)
          .filter((child) => !skipped(node, child))
          .flatMap(visit)
  return visit(root)
}

function skipped(parent: Node, child: Node) {
  if (parent.type === "MemberExpression") return child === parent.property && !parent.computed
  if (parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition")
    return child === parent.key && !parent.computed && !(parent.type === "Property" && parent.shorthand)
  if (parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement")
    return child === parent.label
  return false
}
