export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LanguageModel } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Context, Effect, Layer, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Agent } from "../../agent.js"
import { ModelResolver } from "../../model-resolver.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { SessionSchema } from "../schema.js"
import { ModelFallback } from "./model-fallback.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID },
) {
  override get message() {
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}
export type Error = ModelNotSelectedError | ModelUnavailableError | ModelResolver.Error
export type Resolved = ModelResolver.Resolved

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: LanguageModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (models: ReadonlyArray<Model.Info>, ref: Model.Ref) =>
        models.find((model) => model.providerID === ref.providerID && model.id === ref.id)
      const findFallback = (models: ReadonlyArray<Model.Info>, ref: Model.Ref) =>
        ModelFallback.candidates(ref, undefined, models)
          .map((candidate) => find(models, candidate))
          .find((model) => model !== undefined)
      if (session.model) {
        const models = yield* available()
        const info = find(models, session.model) ?? findFallback(models, session.model)
        if (info) return { info, variant: info.id === session.model.id ? session.model.variant : undefined }
        return yield* new ModelUnavailableError({ providerID: session.model.providerID, modelID: session.model.id })
      }
      const agent = (yield* agents.select(session.agent)).info?.model
      if (agent) {
        const models = yield* available()
        const preferred = find(models, agent) ?? findFallback(models, agent)
        if (preferred) return { info: preferred, variant: preferred.id === agent.id ? agent.variant : undefined }
      }
      const info = yield* resolver.fallback()
      if (info) return { info, variant: undefined }
      return yield* new ModelNotSelectedError({ sessionID: session.id })
    })
    const resolveReachable = Effect.fn("SessionRunnerModel.resolveReachable")(function* (
      primary: Resolved,
      settings: Readonly<Record<string, unknown>> | undefined,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const models = yield* available()
      const fallbacks = ModelFallback.candidates(primary.ref, settings, models)
      if (fallbacks.length === 0) return primary
      const primaryUp = yield* Effect.promise(() =>
        ModelFallback.probeEndpoint(primary.model.route.endpoint.baseURL, primary.ref.providerID),
      )
      if (primaryUp) return primary
      for (const candidate of fallbacks) {
        const info = models.find((item) => item.providerID === candidate.providerID && item.id === candidate.id)
        if (!info) continue
        const resolved = yield* resolver.resolveModel(info, candidate.variant).pipe(Effect.orElseSucceed(() => undefined))
        if (!resolved) continue
        const up = yield* Effect.promise(() =>
          ModelFallback.probeEndpoint(resolved.model.route.endpoint.baseURL, resolved.ref.providerID),
        )
        if (!up) continue
        yield* Effect.logWarning("primary model unreachable; falling back", {
          from: ModelFallback.refKey(primary.ref),
          to: ModelFallback.refKey(resolved.ref),
        })
        return resolved
      }
      return primary
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request) {
        const selected = yield* select(session, available)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        if (model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant) {
          const resolved = yield* resolver.resolveModel(selected.info, selected.variant)
          return yield* resolveReachable(resolved, selected.info.settings, available)
        }
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved = model.providerID === ref.providerID ? yield* resolver.resolve(model) : undefined
        if (resolved) return yield* resolveReachable(resolved, selected.info.settings, available)
        return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ModelResolver.node, Agent.node, PluginHooks.node],
})
