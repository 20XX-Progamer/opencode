import { describe, expect, test } from "bun:test"
import { CodeMode } from "@opencode/codemode"
import { AutomationCode } from "@opencode/core/automation/code"
import { CodeModeFunctionSource } from "@opencode/core/codemode/function-source"

const fields = new Map([["automation.create", [["action", "code"]]]])

const inline = (code: string) => {
  const compiled = CodeMode.compile(code)
  if (!compiled.ok) throw new Error(compiled.error.message)
  return CodeModeFunctionSource.inline(code, compiled.value.ast, fields)
}

describe("CodeModeFunctionSource.inline", () => {
  test("passes an inline function's source where a tool takes code, keeping line numbers", () => {
    const fn = "async (input) => {\n  const tick = `run ${input.runs}\\n`\n  return { send: { prompt: tick } }\n}"
    const code = `await tools.automation.create({ name: "a", action: { type: "code", code: ${fn} } })\nreturn 1`
    const result = inline(code)
    if (!result.ok || result.code === undefined) throw new Error("expected a rewrite")
    expect(result.code.split("\n").length).toBe(code.split("\n").length)
    const literal = result.code.slice(result.code.indexOf("code: ") + 6, result.code.lastIndexOf(" } })"))
    expect(new Function(`return ${literal}`)()).toBe(fn)
  })

  test("leaves strings, other fields and other tools alone", () => {
    expect(inline('await tools.automation.create({ action: { code: "return 1" } })')).toEqual({
      ok: true,
      code: undefined,
    })
    expect(inline("await tools.automation.list({ code: async () => 1 })")).toEqual({ ok: true, code: undefined })
  })

  test("rejects a function that uses a variable of the surrounding script", () => {
    const result = inline(
      "const channel = 'C1'\nawait tools.automation.create({ action: { code: async (input) => {\n  const n = input.runs\n  return { state: channel }\n} } })",
    )
    expect(result).toMatchObject({ ok: false, error: { kind: "UnsupportedSyntax", location: { line: 4, column: 19 } } })
    if (!result.ok) expect(result.error.message).toContain("uses `channel`")
  })

  test("allows the function's own variables, parameters, properties and globals", () => {
    const result = inline(
      "const runs = 3\nawait tools.automation.create({ action: { code: async ({ runs }) => {\n  const state = { runs }\n  return { state, now: Date.now(), x: await tools.slack.read_thread({}) }\n} } })",
    )
    expect(result.ok && result.code !== undefined).toBe(true)
  })
})

describe("CodeModeFunctionSource.inline scopes", () => {
  test("finds an outer variable a nested callback's parameter shadows only inside that callback", () => {
    const result = inline(
      "const x = 1\nawait tools.automation.create({ action: { code: async () => { [1].map((x) => x); return x } } })",
    )
    expect(result).toMatchObject({ ok: false, error: { location: { line: 2, column: 89 } } })
  })

  test("allows a run global that some other function in the script uses as a parameter", () => {
    const result = inline(
      "[1].map((state) => state)\nawait tools.automation.create({ action: { code: async () => ({ state: state ?? 0 }) } })",
    )
    expect(result.ok && result.code !== undefined).toBe(true)
  })

  test("resolves var hoisting and block scopes", () => {
    expect(
      inline(
        "{ const y = 1 }\nawait tools.automation.create({ action: { code: async () => { var y = 2; if (y) { let z = y } return y } } })",
      ).ok,
    ).toBe(true)
    expect(
      inline("if (true) { var y = 1 }\nawait tools.automation.create({ action: { code: async () => y } })").ok,
    ).toBe(false)
  })
})

describe("AutomationCode.body", () => {
  test("calls a function's source with the run's input", () => {
    expect(AutomationCode.body("async (input) => input.runs")).toBe("return await (async (input) => input.runs)(input)")
  })

  test("keeps a program as it is", () => {
    expect(AutomationCode.body("if (runs < 2) return\nreturn { done: true }")).toBe(
      "if (runs < 2) return\nreturn { done: true }",
    )
  })
})
