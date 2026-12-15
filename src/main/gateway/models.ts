import type { ModelChoices, ModelOption } from "../../shared/types"
import type { KeyModel } from "./service"

type KeyTab = { providerID: string; label: string; models: KeyModel[] }

/**
 * The model menu while AI Gateway keys are saved: a tab per key, listing the models ctrl got from AI Gateway for
 * that key (not what opencode loaded, which can lag behind). Variants come from opencode when it knows the model
 * (the ones it accepts), AI Gateway's reasoning efforts otherwise.
 */
export function gatewayChoices(keys: KeyTab[], opencodeModels: ModelOption[], defaultProvider: string | null): ModelChoices | null {
  const tabs = keys.filter((k) => k.models.length)
  if (!tabs.length) return null
  const known = new Map(opencodeModels.map((m) => [`${m.providerID}/${m.id}`, m]))
  const models = tabs.flatMap((k) =>
    k.models
      .map((m): ModelOption => {
        const oc = known.get(`${k.providerID}/${m.id}`)
        return {
          providerID: k.providerID,
          id: m.id,
          name: m.name ?? oc?.name ?? m.id,
          providerName: k.label,
          vendor: m.id.includes("/") ? m.id.split("/")[0] : undefined,
          released: m.released ?? oc?.released ?? 0,
          variants: oc?.variants ?? m.efforts ?? [],
        }
      })
      .sort((a, b) => (a.vendor ?? "").localeCompare(b.vendor ?? "") || b.released - a.released || a.name.localeCompare(b.name)),
  )
  return {
    models,
    providers: tabs.map((k) => ({ id: k.providerID, name: k.label })),
    byKey: true,
    ...(defaultProvider && tabs.some((k) => k.providerID === defaultProvider) ? { defaultProvider } : {}),
  }
}
