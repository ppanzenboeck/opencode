import { describe, expect, test } from "bun:test"
import { AIError, LanguageModel, Message, SystemPart, TransportError, isContextOverflow } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { compileRequest } from "@opencode/ai/testing"
import { classifyProviderFailure } from "../../ai/src/provider-error.js"
import { Config } from "@opencode/core/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { make as makeStrata } from "@opencode/core/plugin/provider/strata"
import { Provider } from "@opencode/core/provider"
import { ModelFallback } from "@opencode/core/session/runner/model-fallback"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionMessage } from "@opencode/core/session/message"
import { DateTime, Effect, Layer } from "effect"
import { eventually } from "./lib/eventually"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(Layer.merge(PluginTestLayer, Config.testLayer()))

describe("panz Strata & Ollama adaptations", () => {
  test("classifies Strata context overflow message as context-overflow", () => {
    const msg = "prompt (131732 tokens) leaves no room to answer in the context (131072)"
    expect(isContextOverflow(msg)).toBe(true)
    const classified = classifyProviderFailure({ message: msg, status: 400 })
    expect(classified).toMatchObject({ _tag: "InvalidRequest", classification: "context-overflow" })
  })

  test("resolves Strata -> Ollama fallback candidates for 4090 and 5070", () => {
    const strata4090 = ModelFallback.candidates(
      Model.Ref.make({ providerID: Provider.ID.make("strata"), id: Model.ID.make("qwen3.8-flash-next") }),
      undefined,
    )
    const keys4090 = strata4090.map((ref) => ModelFallback.refKey(ref))
    expect(keys4090).toContain("strata-5070/qwen3.8-flash-next")
    expect(keys4090).toContain("ollama/qwen3.8:27b")
    expect(keys4090).toContain("ollama-5070/qwen3.5:9b")
    expect(keys4090.indexOf("strata-5070/qwen3.8-flash-next")).toBeLessThan(keys4090.indexOf("ollama-5070/qwen3.5:9b"))
    expect(keys4090.indexOf("ollama/qwen3.8:27b")).toBeLessThan(keys4090.indexOf("ollama-5070/qwen3.5:9b"))

    const strata5070 = ModelFallback.candidates(
      Model.Ref.make({ providerID: Provider.ID.make("strata-5070"), id: Model.ID.make("qwen3.8-flash-next") }),
      { fallbacks: ["ollama-5070/qwen3.5:9b", "ollama/qwen3.8:27b"] },
    )
    expect(strata5070.map((ref) => ModelFallback.refKey(ref)).slice(0, 2)).toEqual([
      "ollama-5070/qwen3.5:9b",
      "ollama/qwen3.8:27b",
    ])
  })

  test("recognizes ECONNREFUSED transport failure as fallback-eligible", () => {
    const error = new AIError({
      reason: new TransportError({
        message: "Unable to connect",
        transport: "http",
        operation: "request",
        code: "ECONNREFUSED",
        delivery: "not-sent",
      }),
    })
    expect(ModelFallback.isFallbackEligibleError(error)).toBe(true)
  })

  test("SubagentCompletion falls back to reasoning text when no text part was emitted", () => {
    const msg: SessionMessage.Assistant = {
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: "super-worker" as any,
      model: { providerID: "strata-5070" as any, id: "qwen3.8-flash-next" as any },
      time: { created: DateTime.nowUnsafe() },
      content: [{ type: "reasoning", text: "Analyzed SliderHapticFeedbackProvider.kt lines 70-110." }],
    }
    expect(SubagentCompletion.text(msg)).toBe("Analyzed SliderHapticFeedbackProvider.kt lines 70-110.")
  })

  test("OpenAIChat ensures a fallback user message for Ollama when none is present", async () => {
    const route = OpenAIChat.route.with({
      provider: "ollama",
      endpoint: { baseURL: "http://127.0.0.1:11434/v1" },
    })
    const compiled = await Effect.runPromise(
      compileRequest({
        model: LanguageModel.make({ id: "qwen3.8:27b", provider: "ollama", route }),
        system: [SystemPart.make("You are helpful.")],
        messages: [Message.assistant("Previous summary")],
        tools: [],
      }),
    )
    const body = compiled.body as { messages: Array<{ role: string; content: string }> }
    expect(body.messages.some((m) => m.role === "user")).toBe(true)
  })

  it.live("StrataPlugin discovers models and caps client context at 120K (122880)", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const headers: Array<string | null> = []
        return {
          headers,
          server: Bun.serve({
            port: 0,
            fetch: (request) => {
              headers.push(request.headers.get("authorization"))
              return Response.json({
                object: "list",
                data: [
                  {
                    id: "qwen3.8-flash-next-iq3_s",
                    owned_by: "strata",
                    max_model_len: 131072,
                    limit: { context: 131072, output: 131064 },
                    architecture: { input_modalities: ["text", "image"] },
                  },
                ],
              })
            },
          }),
        }
      }),
      ({ server, headers }) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          const host = yield* PluginHost.make(plugin, "test")
          const models = yield* Model.Service
          yield* makeStrata()(server.url.origin, "1 hour").effect(host)
          const model = yield* eventually(
            models.get(Provider.ID.make("strata"), Model.ID.make("qwen3.8-flash-next-iq3_s")),
            (value) => value !== undefined,
          )
          expect(headers[0]).toBe("Bearer strata")
          expect(model).toMatchObject({
            limit: { context: 122_880, output: 12_288 },
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          })
        }),
      ({ server }) => Effect.sync(() => server.stop(true)),
    ),
  )

  test("validates global ~/.config/opencode/opencode.jsonc cleanly", async () => {
    const file = Bun.file(`${process.env.HOME}/.config/opencode/opencode.jsonc`)
    if (!(await file.exists())) return
    const parsed = JSON.parse(await file.text())
    const normalized = ConfigNormalize.normalize(parsed)
    expect(normalized.type).toBe("normalized")
    if (normalized.type === "normalized") {
      expect(normalized.diagnostics).toEqual([])
    }
  })
})
