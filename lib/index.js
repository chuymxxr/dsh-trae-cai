import { createTraeMultiHost } from './host.js'

export const name = 'dsh-trae-cai'

/**
 * No hard Cordis service dependencies (`inject = []`): inside host.js we bind
 * `connection`, `credentials`, and `llm` via `ctx.inject` so this plugin works
 * regardless of startup order.
 */
export const inject = []

export function apply(ctx, _config) {
  createTraeMultiHost(ctx, {}, {})
}
