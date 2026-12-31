import { describe, expect, test } from "bun:test"
import { KiloSessionPrompt } from "../../src/kilocode/session/prompt"

const yolo = { permission: "*", pattern: "*", action: "allow" as const }

describe("KiloSessionPrompt.agentSwitchReset", () => {
  test("drops every stored rule from the previous agent", () => {
    const reset = KiloSessionPrompt.agentSwitchReset({
      existing: [
        { permission: "bash", pattern: "git status", action: "allow" },
        { permission: "edit", pattern: "*", action: "deny" },
        { permission: "read", pattern: "docs/**", action: "allow" },
      ],
      toggles: [],
    })
    expect(reset).toEqual([])
  })

  test("keeps an explicit allow-everything (YOLO) rule", () => {
    const reset = KiloSessionPrompt.agentSwitchReset({
      existing: [
        { permission: "edit", pattern: "*", action: "deny" },
        yolo,
        { permission: "bash", pattern: "*", action: "ask" },
      ],
      toggles: [],
    })
    expect(reset).toEqual([yolo])
  })

  test("re-applies the switching prompt's tool toggles", () => {
    const reset = KiloSessionPrompt.agentSwitchReset({
      existing: [{ permission: "edit", pattern: "*", action: "deny" }],
      toggles: [{ permission: "write", pattern: "*", action: "deny" }],
    })
    expect(reset).toEqual([{ permission: "write", pattern: "*", action: "deny" }])
  })

  test("an explicit toggle on * replaces the stored YOLO rule", () => {
    const reset = KiloSessionPrompt.agentSwitchReset({
      existing: [yolo, { permission: "edit", pattern: "*", action: "deny" }],
      toggles: [{ permission: "*", pattern: "*", action: "deny" }],
    })
    expect(reset).toEqual([{ permission: "*", pattern: "*", action: "deny" }])
  })

  test("combines YOLO retention, old-rule dropping, and toggles", () => {
    const reset = KiloSessionPrompt.agentSwitchReset({
      existing: [
        { permission: "bash", pattern: "git status", action: "allow" },
        yolo,
        { permission: "question", pattern: "*", action: "deny" },
        { permission: "task", pattern: "*", action: "deny" },
      ],
      toggles: [{ permission: "edit", pattern: "*", action: "allow" }],
    })
    expect(reset).toEqual([yolo, { permission: "edit", pattern: "*", action: "allow" }])
  })

  test("empty ruleset stays empty", () => {
    expect(KiloSessionPrompt.agentSwitchReset({ existing: [], toggles: [] })).toEqual([])
  })
})