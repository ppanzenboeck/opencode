import { Effect, Schema } from "effect"
import { createLocalProviderPlugin } from "./local.js"

const Details = Schema.Struct({
  parent_model: Schema.String.pipe(Schema.optional),
  format: Schema.String,
  family: Schema.String,
  families: Schema.Array(Schema.String).pipe(Schema.optional),
  parameter_size: Schema.String,
  quantization_level: Schema.String,
})

const RemoteModel = Schema.Struct({
  name: Schema.String,
  model: Schema.String,
  remote_model: Schema.String.pipe(Schema.optional),
  remote_host: Schema.String.pipe(Schema.optional),
  modified_at: Schema.String,
  size: Schema.Int,
  digest: Schema.String,
  details: Details,
})

const TagsResponse = Schema.Struct({ models: Schema.Array(RemoteModel) })
const ShowRequest = Schema.Struct({ model: Schema.String })
const ShowResponse = Schema.Struct({
  parameters: Schema.String.pipe(Schema.optional),
  license: Schema.String.pipe(Schema.optional),
  modified_at: Schema.String.pipe(Schema.optional),
  details: Details.pipe(Schema.optional),
  template: Schema.String.pipe(Schema.optional),
  capabilities: Schema.Array(Schema.String).pipe(Schema.optional),
  model_info: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optional),
})

type DiscoveredModel = typeof RemoteModel.Type & { show: typeof ShowResponse.Type }
type ShowCache = {
  apiKey?: string
  entries: Map<string, { digest: string; info: typeof ShowResponse.Type }>
}

const shows = new Map<string, ShowCache>()

const SMALL_OLLAMA_MODEL = /(?:^|[:\-_])(?:1|2|3|4|7|8|9|12|14)b\b|dolphin/i
const MAX_LOCAL_CONTEXT = 49_152
const MAX_SMALL_CONTEXT = 32_768

const defaultOllamaContext = (providerID: string, modelID: string, raw: number | undefined) => {
  if (providerID === "ollama" && (typeof raw !== "number" || raw <= 131_072)) return raw
  const cap = SMALL_OLLAMA_MODEL.test(modelID) || providerID === "ollama-5070" ? MAX_SMALL_CONTEXT : MAX_LOCAL_CONTEXT
  if (typeof raw !== "number" || raw <= 0) return cap
  return Math.min(raw, cap)
}

const createOllamaPlugin = (options?: {
  readonly id?: string
  readonly providerID?: string
  readonly name?: string
  readonly origin?: string
}) =>
  createLocalProviderPlugin({
    id: options?.id ?? "opencode.provider.ollama",
    providerID: options?.providerID ?? "ollama",
    name: options?.name ?? "Ollama",
    origin: options?.origin ?? "http://127.0.0.1:11434",
    stripPathSuffix: /\/(?:v1|api)$/,
    discover: (client) =>
      Effect.gen(function* () {
        const cached = shows.get(client.root)
        const previous = cached && cached.apiKey === client.apiKey ? cached.entries : new Map()
        shows.set(client.root, { apiKey: client.apiKey, entries: previous })
        const response = yield* client.getJson("/api/tags", TagsResponse)
        const summaries = response.models
          .filter((model) => model.model.length > 0)
          .toSorted((a, b) => a.model.localeCompare(b.model))
        const entries = new Map<string, { digest: string; info: typeof ShowResponse.Type }>()
        const models = yield* Effect.forEach(
          summaries,
          (model) =>
            Effect.gen(function* () {
              const saved = previous.get(model.model)
              const info =
                saved?.digest === model.digest
                  ? saved.info
                  : yield* client.postJson("/api/show", ShowRequest, { model: model.model }, ShowResponse)
              entries.set(model.model, { digest: model.digest, info })
              return { ...model, show: info }
            }).pipe(Effect.orElseSucceed(() => undefined)),
          { concurrency: 4 },
        )
        shows.set(client.root, { apiKey: client.apiKey, entries })
        return models.filter(
          (model): model is DiscoveredModel =>
            model !== undefined && (model.show.capabilities?.includes("completion") ?? false),
        )
      }),
    model: (item) => {
      const raw = Object.entries(item.show.model_info ?? {}).flatMap(([key, value]) =>
        key.endsWith(".context_length") && typeof value === "number" && value > 0 ? [value] : [],
      )[0]
      return {
        id: item.model,
        name: item.name || item.model,
        family: item.show.details?.family || item.details.family,
        tools: item.show.capabilities?.includes("tools"),
        vision: item.show.capabilities?.includes("vision"),
        context: defaultOllamaContext(options?.providerID ?? "ollama", item.model, raw),
      }
    },
  })

export const make = createOllamaPlugin()
export const OllamaPlugin = make()
export const Ollama5070Plugin = createOllamaPlugin({
  id: "opencode.provider.ollama-5070",
  providerID: "ollama-5070",
  name: "Ollama (RTX 5070)",
  origin: "http://192.168.1.225:11434",
})()
