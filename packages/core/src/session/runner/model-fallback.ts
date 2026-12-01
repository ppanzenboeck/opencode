export * as ModelFallback from "./model-fallback.js"

import { AIError } from "@opencode/ai/effect"
import { Model } from "../../model.js"

const UNREACHABLE_TTL_MS = 30_000
const REACHABLE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 400

const DEFAULT_PROVIDER_FALLBACKS: Record<string, readonly string[]> = {
  strata: [
    "strata-5070/qwen3.8-flash-next",
    "ollama/qwen3.8:27b",
    "ollama/gemma4:31b",
    "ollama/gemma4:26b",
    "ollama-5070/qwen3.5:9b",
    "ollama-5070/gemma4:12b",
  ],
  ollama: [
    "strata/qwen3.8-flash-next",
    "strata-5070/qwen3.8-flash-next",
    "ollama/gemma4:31b",
    "ollama/gemma4:26b",
    "ollama-5070/qwen3.5:9b",
    "ollama-5070/gemma4:12b",
  ],
  "strata-5070": [
    "ollama-5070/qwen3.5:9b",
    "ollama-5070/gemma4:12b",
    "strata/qwen3.8-flash-next",
    "strata/qwen3.8-flash-next-iq3_s",
    "ollama/qwen3.8:27b",
  ],
  "ollama-5070": ["strata/qwen3.8-flash-next", "strata/qwen3.8-flash-next-iq3_s", "ollama/qwen3.8:27b"],
}

const unreachableUntil = new Map<string, number>()
const reachableUntil = new Map<string, number>()

export const refKey = (ref: Pick<Model.Ref, "providerID" | "id">) => `${ref.providerID}/${ref.id}`

const normalizeEndpointKey = (baseURL: string) => baseURL.replace(/\/+$/, "")

export const markUnreachable = (baseURL: string | undefined, now = Date.now()) => {
  if (!baseURL) return
  const key = normalizeEndpointKey(baseURL)
  reachableUntil.delete(key)
  unreachableUntil.set(key, now + UNREACHABLE_TTL_MS)
}

export const markReachable = (baseURL: string | undefined, now = Date.now()) => {
  if (!baseURL) return
  const key = normalizeEndpointKey(baseURL)
  unreachableUntil.delete(key)
  reachableUntil.set(key, now + REACHABLE_TTL_MS)
}

export const isMarkedUnreachable = (baseURL: string | undefined, now = Date.now()) => {
  if (!baseURL) return false
  const until = unreachableUntil.get(normalizeEndpointKey(baseURL))
  if (until === undefined) return false
  if (now >= until) {
    unreachableUntil.delete(normalizeEndpointKey(baseURL))
    return false
  }
  return true
}

export const resetCache = () => {
  unreachableUntil.clear()
  reachableUntil.clear()
}

export const parseConfiguredFallbacks = (settings: Readonly<Record<string, unknown>> | undefined): Model.Ref[] => {
  const raw = settings?.fallbacks
  if (!Array.isArray(raw)) return []
  const refs: Model.Ref[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    try {
      refs.push(Model.Ref.parse(item))
    } catch {
      // Ignore invalid fallback refs in user settings.
    }
  }
  return refs
}

export const candidates = (
  primary: Pick<Model.Ref, "providerID" | "id">,
  settings: Readonly<Record<string, unknown>> | undefined,
  available: readonly Model.Info[] = [],
): Model.Ref[] => {
  const configured = parseConfiguredFallbacks(settings)
  const builtin = (DEFAULT_PROVIDER_FALLBACKS[primary.providerID] ?? []).map((spec) => Model.Ref.parse(spec))
  const extraOllama =
    primary.providerID === "strata"
      ? available
          .filter((item) => item.providerID === "ollama" && Model.supportsText(item))
          .map((item) => Model.Ref.make({ providerID: item.providerID, id: item.id }))
      : []

  const seen = new Set<string>([refKey(primary)])
  const result: Model.Ref[] = []
  for (const ref of [...configured, ...builtin, ...extraOllama]) {
    const key = refKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(ref)
  }
  return result
}

export const isFallbackEligibleError = (cause: AIError): boolean => {
  if (cause.reason._tag === "Transport") {
    if (cause.reason.delivery === "accepted" && cause.reason.operation !== "request") return false
    const code = cause.reason.code
    if (
      code === "ECONNREFUSED" ||
      code === "EHOSTUNREACH" ||
      code === "ENETUNREACH" ||
      code === "ENOTFOUND" ||
      code === "EAI_AGAIN" ||
      code === "ECONNRESET" ||
      code === "ConnectionRefused" ||
      code === "Timeout" ||
      cause.reason.delivery === "not-sent" ||
      cause.reason.phase === "connect"
    )
      return true
    return /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|Unable to connect|ConnectionRefused|timed out/i.test(
      cause.reason.message,
    )
  }
  if (cause.reason._tag === "Timeout") return true
  if (cause.reason._tag === "ProviderInternal") {
    const status = cause.reason.http?.status
    return status === 502 || status === 503 || status === 504
  }
  return false
}

const probeURLFor = (baseURL: string, providerID: string) => {
  const trimmed = baseURL.replace(/\/+$/, "")
  if (providerID === "ollama" || providerID.startsWith("ollama-") || trimmed.includes(":11434")) {
    return `${trimmed.replace(/\/(?:v1|api)$/, "")}/api/tags`
  }
  return trimmed.endsWith("/v1") ? `${trimmed}/models` : `${trimmed}/v1/models`
}

export const probeEndpoint = async (
  baseURL: string | undefined,
  providerID: string,
  headers?: Record<string, string>,
): Promise<boolean> => {
  if (!baseURL) return true
  const key = normalizeEndpointKey(baseURL)
  const now = Date.now()
  if (isMarkedUnreachable(key, now)) return false
  const cachedReachable = reachableUntil.get(key)
  if (cachedReachable !== undefined && now < cachedReachable) return true

  try {
    const url = probeURLFor(key, providerID)
    const response = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (response.status >= 500) {
      markUnreachable(key, now)
      return false
    }
    markReachable(key, now)
    return true
  } catch {
    markUnreachable(key, now)
    return false
  }
}
