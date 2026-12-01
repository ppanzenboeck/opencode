import { Effect, Schema } from "effect"
import { createLocalProviderPlugin } from "./local.js"

// Cap Strata client context window at 120K to avoid the 131K KV-streaming wall.
const MAX_CLIENT_CONTEXT = 122_880
const MAX_CLIENT_OUTPUT = 12_288

const RemoteModel = Schema.Struct({
  id: Schema.String,
  owned_by: Schema.String.pipe(Schema.optional),
  max_model_len: Schema.NullOr(Schema.Int).pipe(Schema.optional),
  context_length: Schema.NullOr(Schema.Int).pipe(Schema.optional),
  limit: Schema.Struct({
    context: Schema.NullOr(Schema.Int).pipe(Schema.optional),
    output: Schema.NullOr(Schema.Int).pipe(Schema.optional),
  }).pipe(Schema.optional),
  architecture: Schema.Struct({
    input_modalities: Schema.Array(Schema.String).pipe(Schema.optional),
  }).pipe(Schema.optional),
})

const Response = Schema.Struct({ data: Schema.Array(RemoteModel) })

const contextLimit = (item: typeof RemoteModel.Type) => {
  const raw = item.limit?.context ?? item.context_length ?? item.max_model_len
  if (typeof raw !== "number" || raw <= 0) return MAX_CLIENT_CONTEXT
  return Math.min(raw, MAX_CLIENT_CONTEXT)
}

const outputLimit = (item: typeof RemoteModel.Type) => {
  const raw = item.limit?.output
  if (typeof raw !== "number" || raw <= 0) return MAX_CLIENT_OUTPUT
  return Math.min(raw, MAX_CLIENT_OUTPUT)
}

export const make = (options?: {
  readonly id?: string
  readonly providerID?: string
  readonly name?: string
  readonly origin?: string
}) =>
  createLocalProviderPlugin({
    id: options?.id ?? "opencode.provider.strata",
    providerID: options?.providerID ?? "strata",
    name: options?.name ?? "Strata",
    origin: options?.origin ?? "http://127.0.0.1:8088",
    apiKey: "strata",
    discover: (client) =>
      Effect.gen(function* () {
        const response = yield* client.getJson("/v1/models", Response)
        return response.data
          .filter((model) => model.id.length > 0 && (!model.owned_by || model.owned_by === "strata"))
          .toSorted((a, b) => a.id.localeCompare(b.id))
      }),
    model: (item) => ({
      id: item.id,
      name: item.id,
      tools: true,
      vision: item.architecture?.input_modalities?.includes("image") ?? false,
      context: contextLimit(item),
      output: outputLimit(item),
    }),
  })

export const StrataPlugin = make()()
export const Strata5070Plugin = make({
  id: "opencode.provider.strata-5070",
  providerID: "strata-5070",
  name: "Strata (RTX 5070)",
  origin: "http://192.168.1.225:8088",
})()
