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
):
  | { readonly ok: true; readonly code: string | undefined }
  | { readonly ok: false; readonly error: CodeMode.Diagnostic } {
  const program = ast as Node
  const found = nodes(program).flatMap((node) => {
    if (node.type !== "CallExpression") return []
    const path = toolPath(node.callee)
    const paths = path === undefined ? undefined : fields.get(path)
    const input = (node.arguments as ReadonlyArray<Node>)[0]
    if (paths === undefined || input === undefined) return []
    return paths.flatMap((field) => {
      const value = field.reduce<Node | undefined>(
        (at, key) => (at === undefined ? undefined : property(at, key)),
        input,
      )
      return value !== undefined && (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression")
        ? [{ fn: value, tool: path!, field: field.join(".") }]
        : []
    })
  })
  if (found.length === 0) return { ok: true, code: undefined }
  for (const item of found) {
    const used = outerReference(program, item.fn)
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
    const name = at.computed
      ? key.type === "Literal" && typeof key.value === "string"
        ? key.value
        : undefined
      : key.name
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

const propertyName = (key: Node) =>
  key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : undefined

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

/**
 * The first identifier in `fn` that reads a variable bound outside it, resolving each name through the scopes it sits in.
 * Names bound nowhere are globals, which the tool's runtime provides.
 */
function outerReference(root: Node, fn: Node): Node | undefined {
  const visit = (
    node: Node,
    scopes: ReadonlyArray<ReadonlySet<string>>,
    boundary: number | undefined,
  ): Node | undefined => {
    const own = scopeNames(node)
    const inner = own === undefined ? scopes : [...scopes, own]
    // Scopes from this index on belong to the function; a name resolved before it is the surrounding script's.
    const start = node === fn ? scopes.length : boundary
    if (start !== undefined && node.type === "Identifier") {
      const at = inner.findLastIndex((scope) => scope.has(String(node.name)))
      if (at !== -1 && at < start) return node
    }
    for (const child of children(node)) {
      if (skipped(node, child)) continue
      if (start === undefined && !(child.start <= fn.start && fn.end <= child.end)) continue
      const found = visit(child, inner, start)
      if (found !== undefined) return found
    }
    return undefined
  }
  return visit(root, [], undefined)
}

/** The names a node binds for the code inside it, or undefined when it doesn't open a scope. */
function scopeNames(node: Node): ReadonlySet<string> | undefined {
  if (node.type === "Program")
    return new Set([...hoisted(node), ...lexical(node.body as Array<Node>)].map((d) => d.name))
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    const body = node.body as Node
    return new Set(
      [
        ...(node.type === "FunctionExpression" ? names(node.id) : []),
        ...(node.params as Array<Node>).flatMap(names),
        ...(body.type === "BlockStatement" ? hoisted(body) : []),
      ].map((d) => d.name),
    )
  }
  if (node.type === "BlockStatement" || node.type === "StaticBlock")
    return new Set(lexical(node.body as Array<Node>).map((d) => d.name))
  if (node.type === "SwitchStatement")
    return new Set(lexical((node.cases as Array<Node>).flatMap((c) => c.consequent as Array<Node>)).map((d) => d.name))
  if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
    const head = (node.type === "ForStatement" ? node.init : node.left) as Node | null
    return new Set(head ? lexical([head]).map((d) => d.name) : [])
  }
  if (node.type === "CatchClause") return new Set(names(node.param).map((d) => d.name))
  if (node.type === "ClassExpression") return new Set(names(node.id).map((d) => d.name))
  return undefined
}

/** `var` and top-level function declarations of a function body or program, not those of functions nested in it. */
function hoisted(body: Node): Array<{ readonly name: string; readonly at: number }> {
  const walk = (node: Node): Array<{ readonly name: string; readonly at: number }> => {
    if (node.type === "VariableDeclaration" && node.kind === "var")
      return [
        ...(node.declarations as Array<Node>).flatMap((d) => names(d.id)),
        ...(node.declarations as Array<Node>).flatMap((d) => (d.init ? walk(d.init as Node) : [])),
      ]
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    )
      return []
    return children(node).flatMap(walk)
  }
  const statements = (body.body as Array<Node>) ?? []
  return [
    ...statements.filter((s) => s.type === "FunctionDeclaration").flatMap((s) => names(s.id)),
    ...statements.flatMap(walk),
  ]
}

/** `let`, `const`, class, function and import bindings declared directly in a list of statements. */
function lexical(statements: ReadonlyArray<Node>): Array<{ readonly name: string; readonly at: number }> {
  return statements.flatMap((s) => {
    if (s.type === "VariableDeclaration" && s.kind !== "var")
      return (s.declarations as Array<Node>).flatMap((d) => names(d.id))
    if (s.type === "ClassDeclaration" || s.type === "FunctionDeclaration") return names(s.id)
    if (s.type === "ImportDeclaration") return (s.specifiers as Array<Node>).flatMap((x) => names(x.local))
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

function skipped(parent: Node, child: Node) {
  if (parent.type === "MemberExpression") return child === parent.property && !parent.computed
  if (parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition")
    return child === parent.key && !parent.computed && !(parent.type === "Property" && parent.shorthand)
  if (parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement")
    return child === parent.label
  return false
}
