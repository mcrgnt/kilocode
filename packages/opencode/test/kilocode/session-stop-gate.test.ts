import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Config } from "@/config/config"
import { KiloStopGate } from "@/kilocode/session/stop-gate"
import { SessionID } from "@/session/schema"
import { TestConfig } from "../fixture/config"

const session = SessionID.make("ses_stop_gate")
const settings = { baseURL: "http://gate.test/v1", model: "qwen4", timeoutMs: 1000, logText: "off" as const }

type Call = { url: string; init: RequestInit }

/** A fetch stub that records requests and answers with a canned completion body. */
function recorder(content = "PROXY", logprob?: number) {
  const calls: Call[] = []
  const fetch = ((url: string, init: RequestInit) => {
    calls.push({ url, init })
    return Promise.resolve(
      Response.json({
        choices: [
          {
            message: { role: "assistant", content },
            ...(logprob === undefined ? {} : { logprobs: { content: [{ token: content.slice(0, 4), logprob }] } }),
          },
        ],
      }),
    )
  }) as unknown as typeof globalThis.fetch
  return { calls, fetch }
}

const config = (gate?: Record<string, unknown>) =>
  TestConfig.make({ get: () => Effect.succeed((gate === undefined ? {} : { gate }) as never) })

test("few-shot prompt defines all three verdicts", () => {
  const prompt = KiloStopGate.prompt()
  for (const verdict of KiloStopGate.Verdict) expect(prompt).toContain(verdict)
  // The false-positive phrasing must be taught explicitly.
  expect(prompt).toContain("не останавливай тесты, они мне нравятся")
  expect(prompt).toContain("STOP_WAIT")
})

test("message text keeps only the user's own text parts", () => {
  const value = KiloStopGate.messageText([
    { type: "text", text: "стоп" },
    { type: "text", text: "synthetic body", synthetic: true },
    { type: "file", mime: "image/png" } as never,
    { type: "text" },
  ])
  expect(value).toBe("стоп")
  expect(KiloStopGate.messageText([])).toBe("")
})

test("parses the enum strictly and rejects garbage", () => {
  expect(KiloStopGate.parseVerdict("PROXY")).toBe("PROXY")
  expect(KiloStopGate.parseVerdict(" stop_kill ")).toBe("STOP_KILL")
  expect(KiloStopGate.parseVerdict("`STOP_WAIT`")).toBe("STOP_WAIT")
  expect(KiloStopGate.parseVerdict("STOP_KILL.\n")).toBe("STOP_KILL")
  expect(KiloStopGate.parseVerdict("The user wants to stop.")).toBeUndefined()
  // A prefix of a verdict is not a verdict.
  expect(KiloStopGate.parseVerdict("STOPPED")).toBeUndefined()
  expect(KiloStopGate.parseVerdict("")).toBeUndefined()
})

test("reads confidence from logprobs when the server returns them", () => {
  expect(KiloStopGate.confidence(recorderBody("PROXY", 0))).toBe(1)
  expect(KiloStopGate.confidence(recorderBody("PROXY", -2.302585))).toBeCloseTo(0.1, 3)
  expect(KiloStopGate.confidence(recorderBody("PROXY"))).toBeUndefined()
  expect(KiloStopGate.confidence({})).toBeUndefined()
})

function recorderBody(content: string, logprob?: number) {
  return {
    choices: [
      {
        message: { role: "assistant", content },
        ...(logprob === undefined ? {} : { logprobs: { content: [{ token: content.slice(0, 4), logprob }] } }),
      },
    ],
  }
}

test("request body is one stateless message with deterministic decoding", () => {
  const parsed = JSON.parse(KiloStopGate.body({ text: "стоп", settings }))
  expect(parsed.model).toBe("qwen4")
  expect(parsed.temperature).toBe(0)
  expect(parsed.max_tokens).toBe(32)
  expect(parsed.messages).toHaveLength(2)
  expect(parsed.messages[0].role).toBe("system")
  expect(parsed.messages[1]).toEqual({ role: "user", content: "стоп" })
})

test("request body disables thinking so the verdict lands in content", () => {
  // A reasoning model spends the whole budget on reasoning_content and answers with null content,
  // which makes every verdict unparsable. The gate must switch thinking off explicitly.
  const parsed = JSON.parse(KiloStopGate.body({ text: "стоп", settings }))
  expect(parsed.chat_template_kwargs).toEqual({ enable_thinking: false })
  expect(parsed.chat_template_kwargs.enable_thinking).toBe(false)
  expect(parsed.max_tokens).toBe(32)
})

test("appends /chat/completions to the configured base url", async () => {
  const { calls, fetch } = recorder()
  await KiloStopGate.classify({ text: "стоп", settings, fetch })
  expect(calls[0]?.url).toBe("http://gate.test/v1/chat/completions")

  const direct = recorder()
  await KiloStopGate.classify({
    text: "стоп",
    settings: { ...settings, baseURL: "http://gate.test/v1/chat/completions/" },
    fetch: direct.fetch,
  })
  expect(direct.calls[0]?.url).toBe("http://gate.test/v1/chat/completions")
})

test("the wire request carries the no-thinking kwargs and the token budget", async () => {
  const { calls, fetch } = recorder("PROXY")
  await KiloStopGate.classify({ text: "стоп", settings, fetch })
  const sent = JSON.parse(String(calls[0]?.init.body))
  expect(sent.chat_template_kwargs.enable_thinking).toBe(false)
  expect(sent.max_tokens).toBe(32)
})

test("every verdict is parsed from a live response", async () => {
  for (const verdict of KiloStopGate.Verdict) {
    const { fetch } = recorder(verdict)
    const result = await KiloStopGate.classify({ text: "стоп", settings, fetch })
    expect(result.verdict).toBe(verdict)
    expect(result.reason).toBeUndefined()
  }
})

test("fails open to PROXY on a timeout", async () => {
  const timedOut = (() =>
    new Promise<Response>((_, reject) => {
      const error = new Error("The operation was aborted")
      error.name = "TimeoutError"
      reject(error)
    })) as unknown as typeof globalThis.fetch
  const result = await KiloStopGate.classify({ text: "стоп", settings, fetch: timedOut })
  expect(result.verdict).toBe("PROXY")
  expect(result.reason).toBe("timeout")
})

test("an aborted request also fails open", async () => {
  const aborted = (() =>
    new Promise<Response>((_, reject) => {
      const error = new Error("aborted")
      error.name = "AbortError"
      reject(error)
    })) as unknown as typeof globalThis.fetch
  const result = await KiloStopGate.classify({ text: "стоп", settings, fetch: aborted })
  expect(result.verdict).toBe("PROXY")
  expect(result.reason).toBe("timeout")
})

test("fails open to PROXY on a network error", async () => {
  const broken = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof globalThis.fetch
  const result = await KiloStopGate.classify({ text: "стоп", settings, fetch: broken })
  expect(result.verdict).toBe("PROXY")
  expect(result.reason).toBe("network")
})

test("fails open when no fetch implementation is available", async () => {
  const result = await KiloStopGate.classify({ text: "стоп", settings, fetch: undefined })
  expect(result.verdict).toBe("PROXY")
})

test("fails open on a non-2xx status, malformed json, and unparsable output", async () => {
  const status = await KiloStopGate.classify({
    text: "стоп",
    settings,
    fetch: (() => new Response("nope", { status: 503 })) as unknown as typeof globalThis.fetch,
  })
  expect(status).toMatchObject({ verdict: "PROXY", reason: "http-503" })

  const malformed = await KiloStopGate.classify({
    text: "стоп",
    settings,
    fetch: (() => new Response("{not json", { status: 200 })) as unknown as typeof globalThis.fetch,
  })
  expect(malformed).toMatchObject({ verdict: "PROXY", reason: "malformed-json" })

  const chatty = recorder("Я думаю, что стоит остановиться").fetch
  const garbage = await KiloStopGate.classify({ text: "стоп", settings, fetch: chatty })
  expect(garbage).toMatchObject({ verdict: "PROXY", reason: "unparsable" })
  expect(garbage.raw).toBeTruthy()
})

test("an empty message never reaches the model", async () => {
  const { calls, fetch } = recorder()
  const result = await KiloStopGate.classifyMessage({
    sessionID: session,
    parts: [{ type: "text", text: "   " }],
    busy: true,
    settings,
    fetch,
  })
  expect(result.verdict).toBe("PROXY")
  expect(result.reason).toBe("empty")
  expect(calls).toHaveLength(0)
})

test("shadow mode: the verdict is reported, never executed", async () => {
  const seen: KiloStopGate.Verdict[] = []
  const result = await KiloStopGate.classifyMessage({
    sessionID: session,
    messageID: "msg_1",
    parts: [{ type: "text", text: "остановись, но допиши текущий файл" }],
    busy: true,
    settings,
    fetch: recorder("STOP_WAIT", -0.1).fetch,
    executor: (verdict) => seen.push(verdict),
  })
  expect(result.verdict).toBe("STOP_WAIT")
  expect(result.confidence).toBeGreaterThan(0.8)
  expect(seen).toEqual(["STOP_WAIT"])
})

test("the default executor logs instead of enforcing", async () => {
  const result = await KiloStopGate.classifyMessage({
    sessionID: session,
    parts: [{ type: "text", text: "стоп" }],
    busy: true,
    settings,
    fetch: recorder("STOP_KILL").fetch,
  })
  expect(result.verdict).toBe("STOP_KILL")
})

test("a failing executor cannot break classification", async () => {
  const result = await KiloStopGate.classifyMessage({
    sessionID: session,
    parts: [{ type: "text", text: "стоп" }],
    busy: true,
    settings,
    fetch: recorder("STOP_KILL").fetch,
    executor: () => {
      throw new Error("executor blew up")
    },
  })
  expect(result.verdict).toBe("STOP_KILL")
})

test("an unavailable spawned-process registry stays optional", async () => {
  const result = await KiloStopGate.classifyMessage({
    sessionID: session,
    parts: [{ type: "text", text: "стоп" }],
    busy: true,
    settings,
    fetch: recorder().fetch,
    spawned: () => Promise.reject(new Error("no registry")),
  })
  expect(result.verdict).toBe("PROXY")
})

test("the gate only runs for a busy session with the flag on", () => {
  expect(KiloStopGate.shouldObserve({ enabled: true, busy: true })).toBe(true)
  expect(KiloStopGate.shouldObserve({ enabled: true, busy: false })).toBe(false)
  expect(KiloStopGate.shouldObserve({ enabled: false, busy: true })).toBe(false)
})

test("config drives the effective settings, with defaults for junk values", () => {
  const defaults = {
    baseURL: KiloStopGate.DEFAULT_BASE_URL,
    model: KiloStopGate.DEFAULT_MODEL,
    timeoutMs: KiloStopGate.DEFAULT_TIMEOUT_MS,
    logText: KiloStopGate.DEFAULT_LOG_TEXT,
  }
  expect(KiloStopGate.settings({})).toEqual(defaults)
  expect(KiloStopGate.settings({ gate: {} })).toEqual(defaults)
  expect(KiloStopGate.settings({ gate: { baseURL: " http://x/v1 ", model: "m", timeout: 250 } })).toEqual({
    baseURL: "http://x/v1",
    model: "m",
    timeoutMs: 250,
    logText: KiloStopGate.DEFAULT_LOG_TEXT,
  })
  expect(KiloStopGate.settings({ gate: { timeout: 0 } }).timeoutMs).toBe(KiloStopGate.DEFAULT_TIMEOUT_MS)
})

test("logText setting parses the enum and falls back to off on junk", () => {
  expect(KiloStopGate.settings({ gate: { logText: "excerpt" } }).logText).toBe("excerpt")
  expect(KiloStopGate.settings({ gate: { logText: "hash" } }).logText).toBe("hash")
  expect(KiloStopGate.settings({ gate: { logText: "off" } }).logText).toBe("off")
  expect(KiloStopGate.settings({ gate: { logText: "junk" } }).logText).toBe(KiloStopGate.DEFAULT_LOG_TEXT)
  // A non-string value must not crash the parser; it falls back to the default.
  expect(KiloStopGate.settings({ gate: { logText: 5 as unknown as string } }).logText).toBe(
    KiloStopGate.DEFAULT_LOG_TEXT,
  )
})

test("content() honors the logText privacy knob", () => {
  const result = { verdict: "STOP_WAIT" as const, latencyMs: 5, raw: "STOP_WAIT" }
  const observation: KiloStopGate.Observation = {
    sessionID: session,
    busy: true,
    bytes: 12,
    hash: "abc123def4567890",
    excerpt: "остановись",
  }
  expect(KiloStopGate.content(result, observation, { ...settings, logText: "off" })).toEqual({})
  expect(KiloStopGate.content(result, observation, { ...settings, logText: "hash" })).toEqual({
    hash: "abc123def4567890",
  })
  expect(KiloStopGate.content(result, observation, { ...settings, logText: "excerpt" })).toEqual({
    hash: "abc123def4567890",
    excerpt: "остановись",
    raw: "STOP_WAIT",
  })
})

const observeWith = (gate: Record<string, unknown> | undefined, fetch: typeof globalThis.fetch) =>
  Effect.runPromise(
    KiloStopGate.observe({
      sessionID: session,
      messageID: "msg_1",
      parts: [{ type: "text", text: "стоп" }],
      busy: true,
      settings: { ...settings, baseURL: "http://gate.test/v1" },
      fetch,
    }),
  )

test("observe swallows a transport failure and still fails open", async () => {
  const broken = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof globalThis.fetch
  const result = await observeWith(undefined, broken)
  expect(result.verdict).toBe("PROXY")
  expect(result.reason).toBe("network")
})

/**
 * Swap the global fetch for the duration of one case. Assigning `undefined` is not the same as
 * deleting the property: a deleted global breaks modules that capture `fetch` at load time.
 */
async function withFetch(fetch: typeof globalThis.fetch | undefined, run: () => Promise<void>) {
  const previous = globalThis.fetch
  globalThis.fetch = fetch as typeof globalThis.fetch
  try {
    await run()
  } finally {
    globalThis.fetch = previous
  }
}

test("admit with the flag off makes zero calls", async () => {
  const { calls, fetch } = recorder()
  await withFetch(fetch, async () => {
    await Effect.runPromise(
      KiloStopGate.admit({
        sessionID: session,
        parts: [{ type: "text", text: "стоп" }],
        busy: true,
        config: config(undefined),
      }),
    )
    await Effect.runPromise(
      KiloStopGate.admit({
        sessionID: session,
        parts: [{ type: "text", text: "стоп" }],
        busy: true,
        config: config({ enabled: false }),
      }),
    )
  })
  expect(calls).toHaveLength(0)
})

test("admit with the flag on classifies exactly once", async () => {
  const { calls, fetch } = recorder("STOP_KILL")
  await withFetch(fetch, () =>
    Effect.runPromise(
      KiloStopGate.admit({
        sessionID: session,
        messageID: "msg_1",
        parts: [{ type: "text", text: "стоп" }],
        busy: true,
        config: config({ enabled: true, baseURL: "http://gate.test/v1" }),
      }),
    ).then(() => Promise.resolve()),
  )
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe("http://gate.test/v1/chat/completions")
  expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
    model: "qwen4",
    temperature: 0,
    max_tokens: 32,
    chat_template_kwargs: { enable_thinking: false },
  })
})

test("admit never rejects when the gate is unreachable", async () => {
  const broken = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof globalThis.fetch
  await withFetch(broken, async () => {
    const result = await Effect.runPromise(
      KiloStopGate.admit({
        sessionID: session,
        parts: [{ type: "text", text: "стоп" }],
        busy: true,
        config: config({ enabled: true, baseURL: "http://gate.test/v1" }),
      }),
    )
    expect(result).toBeUndefined()
  })
})

test("excerpt is byte-bounded and keeps short text intact", () => {
  expect(KiloStopGate.excerpt("стоп")).toBe("стоп")
  const long = KiloStopGate.excerpt("а".repeat(500))
  expect(long.endsWith("...")).toBe(true)
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(203)
  expect(KiloStopGate.excerpt("стоп", 0)).toBe("")
})

test("config decodes the gate section and defaults to off", () => {
  const decode = Schema.decodeUnknownSync(Config.Info)
  const off = decode({})
  expect(off.gate).toBeUndefined()
  expect(KiloStopGate.settings(off)).toEqual({
    baseURL: KiloStopGate.DEFAULT_BASE_URL,
    model: KiloStopGate.DEFAULT_MODEL,
    timeoutMs: KiloStopGate.DEFAULT_TIMEOUT_MS,
    logText: KiloStopGate.DEFAULT_LOG_TEXT,
  })

  const on = decode({ gate: { enabled: true, baseURL: "http://x/v1", model: "qwen4", timeout: 1500, mode: "shadow" } })
  expect(on.gate).toEqual({ enabled: true, baseURL: "http://x/v1", model: "qwen4", timeout: 1500, mode: "shadow" })

  const logText = decode({ gate: { logText: "excerpt" } })
  expect(logText.gate?.logText).toBe("excerpt")
  expect(KiloStopGate.settings(logText).logText).toBe("excerpt")

  // Only shadow exists in Stage 1; an enforce mode, a negative timeout and junk logText are rejected.
  expect(() => decode({ gate: { mode: "enforce" } })).toThrow()
  expect(() => decode({ gate: { timeout: -1 } })).toThrow()
  expect(() => decode({ gate: { logText: "junk" } })).toThrow()
})
