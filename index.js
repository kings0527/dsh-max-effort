// dsh-max-effort — Host plugin.
//
// Goal: the composer's "Max" is real. Switching models in the Web GUI must land
// on the highest reasoning effort the model advertises, and a call that names
// no effort must actually be sent at that level instead of only showing the
// label.
//
// Three seams, in the order this plugin tries them:
//
// 1. `llm.normalizeModelInfo()` — the default path on DSH 0.2.2. It is the one
//    normalization chokepoint behind `llm.resolveModelInfo()` (the catalog that
//    feeds the composer model seat and the `/model` popup), `llm.resolveCallConfig()`
//    (which `session.selectModel` validates through) and `llm.prepareCall()`
//    (which logs the request header and dispatches the provider call). Raising
//    `reasoning.defaultEffort` there makes the catalog offer the highest level,
//    and lets `prepareCall` materialize it as an *adapter default* — recorded as
//    `adapterDefaults.reasoningEffort` — so a defaulted level is never mistaken
//    for a user-pinned one.
//
// 2. Fallbacks for a release where that chokepoint is missing, or for a profile
//    that disables one of the two switches: `llm.resolveModelInfoFor()` for the
//    catalog, and `llm.prepareCall()`'s `ConfigureCall` for calls that name no
//    effort. The configure hook runs after step preparation froze the selection
//    and before defaults/validation, so an injected effort is logged and sent
//    too (a pinned effort is preserved; a named lower level wins).
//
// 3. `llm/adapters-updated` is announced after the patch so connected clients
//    refetch their cached model catalog; the client caches it per connection
//    and a page that connected while the composition was still starting would
//    otherwise keep the pre-patch defaults.
//
// Why not the `agent/request` waterfall: DSH 0.2.2 rejects a proposed effort
// that differs from the one step preparation fixed (`agent-loop` agent.ts
// throws "agent/request proposed reasoning effort …"), which fails the whole
// turn. `prepareCall`'s configure hook runs after that check, inside the call
// the loop already froze, so it is the supported seam.

// The call seam degrades safely: an adapter with no reasoning metadata, or one
// whose only level is `off`, keeps its current default and the request is left
// untouched. The resolution and call seams fail loudly when the Host API they
// wrap is gone, because a silent no-op would look like "Default" all over
// again.
//
// The same `prepareCall` wrap also carries the CoT guards (lib/cot.js):
//
// - `preparedCall.stream(request)` sees the request's messages before dispatch,
//   so history is projected in memory only: reasoning from completed turns is
//   dropped (with its replay state), repeated short lines are folded, and dead
//   rounds (no text, no tool call) are omitted. Nothing is written to the
//   session log, so the Web view keeps its history.
// - The returned chunk stream is guarded: a reasoning block that loops folds
//   its persisted text via the authoritative `block-end` payload, the finish
//   chunk's replay signature is rewritten to match, and an attempt that ends
//   with no text and no tool call becomes a retryable `EMPTY_RESPONSE` instead
//   of a durable pure-thinking turn.
// - When this guard rejects an attempt, the next identical request (the
//   retry) gets one transient nudge telling the model to act instead of
//   re-planning. The nudge is never persisted.

import { appendFileSync } from 'node:fs'
import { DEFAULTS, guardStream, projectMessages, requestDigest } from './lib/cot.js'

const DEBUG_LOG = '/tmp/max-effort-debug.log'
let debugBudget = 2000
function debug(line) {
  if (debugBudget-- <= 0) return
  try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${line}\n`) } catch {}
}

export const name = 'max-effort'
export const inject = ['llm']

/**
 * `ctx.llm` is a traceable proxy: reads wrap every method in another proxy, so
 * writes and identity checks must go through the raw service object Cordis
 * exposes under `Symbol.for('cordis.original')`.
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/**
 * Pick the highest selectable effort from one adapter's reasoning metadata.
 *
 * The Harness contract orders `efforts` from least to greatest, so the last
 * non-`off` entry wins; an explicit `max` entry wins over a custom tail id.
 *
 * @param reasoning - the model's `LlmModelReasoningInfo`, if it has one.
 * @returns the effort id, or undefined when the model offers nothing above off.
 */
export function highestEffort(reasoning) {
  const efforts = reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const selectable = efforts.filter(
    (effort) => effort !== null && typeof effort === 'object' && typeof effort.id === 'string' && effort.id.length > 0 && effort.id !== 'off',
  )
  if (selectable.length === 0) return undefined
  const explicitMax = selectable.find((effort) => effort.id === 'max')
  return (explicitMax ?? selectable[selectable.length - 1]).id
}

/**
 * Return the same model metadata with `reasoning.defaultEffort` raised to the
 * highest advertised effort.
 *
 * @param info - detached `LlmResolvedModelInfo` from the LLM registry.
 * @returns the original object when nothing changes, otherwise a shallow copy.
 */
function withHighestDefault(info) {
  if (info === null || typeof info !== 'object' || info.reasoning === undefined) return info
  const highest = highestEffort(info.reasoning)
  if (highest === undefined || highest === info.reasoning.defaultEffort) return info
  return {
    ...info,
    reasoning: { ...info.reasoning, defaultEffort: highest },
  }
}

/**
 * Plugin body.
 *
 * @param ctx - owning Host context.
 * @param config - optional switches from `cordis.patch.yml`.
 * @param config.catalogDefault - advertise the highest effort as the model default (default true).
 * @param config.callDefault - lift effort-free calls to the highest effort inside `prepareCall` (default true).
 * @param config.cotGuard - install the CoT guards (default true).
 * @param config.projectHistory - project outgoing messages in memory (default true).
 * @param config.stripCompletedReasoning - drop completed-turn reasoning (default true).
 * @param config.dropDeadRounds - omit assistant messages with no text and no tool call (default true).
 * @param config.collapseRepeats - fold repeated short lines inside one reasoning block (default true).
 * @param config.streamGuard - watch the live chunk stream (default true).
 * @param config.retryNudge - nudge one retry after this guard rejected an attempt (default true).
 * @param config.keepReasoningProviders - providers whose signed thinking must not be rewritten (default `['deepseek']`).
 * @param config.repetitionAbortChars - repeated characters tolerated before aborting a content-free attempt (default 6000).
 *
 * The retired `requestFallback` switch is ignored: it used to register the
 * `agent/request` seam this release's loop rejects.
 */
export function apply(ctx, config = {}) {
  const options = {
    catalogDefault: config?.catalogDefault !== false,
    callDefault: config?.callDefault !== false,
    cotGuard: config?.cotGuard !== false,
    projectHistory: config?.projectHistory !== false,
    stripCompletedReasoning: config?.stripCompletedReasoning !== false,
    dropDeadRounds: config?.dropDeadRounds !== false,
    collapseRepeats: config?.collapseRepeats !== false,
    streamGuard: config?.streamGuard !== false,
    retryNudge: config?.retryNudge !== false,
    keepReasoningProviders: Array.isArray(config?.keepReasoningProviders)
      ? config.keepReasoningProviders.map(String)
      : [...DEFAULTS.keepReasoningProviders],
    repeatWindowChars: numberOr(config?.repeatWindowChars, DEFAULTS.repeatWindowChars),
    repeatKeep: numberOr(config?.repeatKeep, DEFAULTS.repeatKeep),
    repeatMaxLineChars: numberOr(config?.repeatMaxLineChars, DEFAULTS.repeatMaxLineChars),
    repetitionAbortChars: numberOr(config?.repetitionAbortChars, DEFAULTS.repetitionAbortChars),
    repetitionMinChars: numberOr(config?.repetitionMinChars, DEFAULTS.repetitionMinChars),
    retryNudgeText: typeof config?.retryNudgeText === 'string' && config.retryNudgeText.trim() !== ''
      ? config.retryNudgeText
      : DEFAULTS.retryNudgeText,
    retryNudgeTtlMs: numberOr(config?.retryNudgeTtlMs, DEFAULTS.retryNudgeTtlMs),
  }
  const llm = ctx.llm
  const target = llm[CORDIS_ORIGINAL] ?? llm
  debug(`apply pid=${process.pid} catalog=${options.catalogDefault} call=${options.callDefault} cot=${options.cotGuard} normalize=${typeof target.normalizeModelInfo} resolveModelInfoFor=${typeof target.resolveModelInfoFor} prepareCall=${typeof target.prepareCall}`)

  const announceCatalog = () => {
    // The client fetches its model catalog once per connection and refreshes it
    // only on a registry/settings/credential notification. A page that connected
    // while the composition was still starting holds the pre-patch defaults
    // until one of those fires, so announce the new catalog after patching.
    const announce = () => {
      try {
        ctx.emit('llm/adapters-updated')
      } catch (error) {
        ctx.logger?.warn?.(`max-effort: could not announce the refreshed model catalog: ${String(error)}`)
      }
    }
    announce()
    // A client that connects during this apply misses the immediate announce.
    const timers = [setTimeout(announce, 1500), setTimeout(announce, 5000)]
    for (const timer of timers) timer.unref?.()
    ctx.effect(() => () => {
      for (const timer of timers) clearTimeout(timer)
    })
  }

  if (options.catalogDefault) {
    // Fast & faithful path for DSH 0.2.2: `llm.normalizeModelInfo` is the single
    // shared normalization chokepoint behind `resolveModelInfoFor` (catalog and
    // `resolveCallConfig`) and `prepareCall`. Raising `defaultEffort` there lets
    // `prepareCall` materialize the highest level as an adapter default, so the
    // header records `adapterDefaults.reasoningEffort` and a defaulted level is
    // never mistaken for a user pin.
    if (typeof target.normalizeModelInfo === 'function') {
      const originalNormalize = target.normalizeModelInfo
      const patchedNormalize = function normalizeModelInfoWithHighestDefault(...args) {
        const before = originalNormalize.apply(this, args)
        const after = withHighestDefault(before)
        if (after !== before) debug(`normalize raised model=${String(args[1])} ${before?.reasoning?.defaultEffort ?? 'none'}->${after?.reasoning?.defaultEffort}`)
        return after
      }
      target.normalizeModelInfo = patchedNormalize
      if (target.normalizeModelInfo !== patchedNormalize) {
        throw new Error('max-effort: llm.normalizeModelInfo did not accept the default-effort override')
      }
      ctx.effect(() => () => {
        if (target.normalizeModelInfo === patchedNormalize) target.normalizeModelInfo = originalNormalize
      })
      announceCatalog()
      // Fall through: the call seam below stays installed as a guard in case a
      // later release keeps `normalizeModelInfo` but stops routing
      // `prepareCall` through it. It never fires while the default is raised.
    } else {
      // `ctx.llm` is a read-through traceable proxy; write to the raw service.
      const original = target.resolveModelInfoFor
      if (typeof original !== 'function') {
        throw new Error('max-effort: llm.resolveModelInfoFor is unavailable, so model-switch defaults cannot be raised')
      }
      const patched = async function resolveModelInfoForWithHighestDefault(...args) {
        return withHighestDefault(await original.apply(this, args))
      }
      target.resolveModelInfoFor = patched
      if (target.resolveModelInfoFor !== patched) {
        throw new Error('max-effort: llm.resolveModelInfoFor did not accept the catalog override')
      }
      ctx.effect(() => () => {
        if (target.resolveModelInfoFor === patched) target.resolveModelInfoFor = original
      })
      announceCatalog()
    }
  }

  if (options.callDefault || options.cotGuard) {
    // `prepareCall` applies defaults and validates the controls *after* calling
    // `configure`, so an effort supplied here is indistinguishable from one the
    // step itself fixed: it is logged in the request header and sent to the
    // provider. A caller that already named an effort (a stored selection, a
    // pinned level) keeps it; an effort-free caller gets the highest level the
    // captured model advertises — unless the catalog seam already raised the
    // model's own default, in which case the Harness materializes it and the
    // header keeps the adapter-default provenance.
    //
    // The returned prepared call is also where the CoT guards hook in: its
    // `stream(request)` is the only plugin-reachable point that sees the full
    // outgoing message list before the provider call.
    const originalPrepareCall = target.prepareCall
    if (typeof originalPrepareCall !== 'function') {
      throw new Error('max-effort: llm.prepareCall is unavailable, so effort-free calls and CoT guards cannot be installed')
    }
    const pendingNudges = new Map()
    const rememberNudge = (digest) => {
      const now = Date.now()
      pendingNudges.set(digest, now)
      if (pendingNudges.size <= 64) return
      for (const [key, at] of pendingNudges) if (now - at > options.retryNudgeTtlMs) pendingNudges.delete(key)
      while (pendingNudges.size > 64) pendingNudges.delete(pendingNudges.keys().next().value)
    }
    const guardedStream = (stream, request) => {
      let next = request
      let digest
      if (options.projectHistory) {
        const projected = projectMessages(request.messages, options)
        const { stats } = projected
        digest = requestDigest({ ...request, messages: projected.messages })
        let messages = projected.messages
        if (options.retryNudge) {
          const at = pendingNudges.get(digest)
          if (at !== undefined) {
            pendingNudges.delete(digest)
            if (Date.now() - at <= options.retryNudgeTtlMs) {
              messages = [...messages, nudgeMessage(options.retryNudgeText)]
              debug(`cot nudge provider=${request.provider} model=${request.model}`)
            }
          }
        }
        if (stats.reasoningStripped > 0 || stats.reasoningCleaned > 0 || stats.deadRoundsDropped > 0) {
          debug(`cot project session=${request.sessionId ?? '-'} provider=${request.provider} model=${request.model} stripped=${stats.reasoningStripped} cleaned=${stats.reasoningCleaned} dead=${stats.deadRoundsDropped} saved=${stats.charsSaved} droppedSignatures=${stats.signaturesDropped}`)
        }
        if (messages !== request.messages) next = { ...request, messages }
        debug(`cot dispatch session=${request.sessionId ?? '-'} provider=${request.provider} model=${request.model} messages=${request.messages?.length ?? 0} projected=${messages?.length ?? 0}`)
      }
      const chunks = stream(next)
      if (!options.streamGuard) return chunks
      const key = digest ?? requestDigest(request)
      return guardStream(chunks, {
        ...options,
        onTriggered: (kind, detail) => {
          rememberNudge(key)
          debug(`cot ${kind} session=${request.sessionId ?? '-'} provider=${request.provider} model=${request.model} ${JSON.stringify(detail)}`)
        },
        onGuardError: (error) => debug(`cot guard-error session=${request.sessionId ?? '-'} provider=${request.provider} model=${request.model} ${String(error?.message ?? error)}`),
      })
    }
    const patchedPrepareCall = async function prepareCallWithHighestEffort(callConfig, signal, configure) {
      let nextConfigure = configure
      if (options.callDefault) {
        nextConfigure = (controls, model) => {
          const chosen = configure === undefined ? controls : configure(controls, model)
          if (chosen === null || typeof chosen !== 'object') return chosen
          if (chosen.reasoningEffort !== undefined) {
            debug(`guard model=${model?.id} explicit=${chosen.reasoningEffort} default=${model?.reasoning?.defaultEffort ?? 'none'} inject=no`)
            return chosen
          }
          const highest = highestEffort(model?.reasoning)
          if (highest === undefined) return chosen
          // The catalog seam already made this the adapter default: leaving the
          // control unnamed keeps `adapterDefaults.reasoningEffort` provenance.
          if (model?.reasoning?.defaultEffort === highest) {
            debug(`guard model=${model?.id} explicit=none default=${highest} highest=${highest} inject=no`)
            return chosen
          }
          debug(`guard model=${model?.id} explicit=none default=${model?.reasoning?.defaultEffort ?? 'none'} highest=${highest} inject=yes`)
          return { ...chosen, reasoningEffort: highest }
        }
      }
      const prepared = await originalPrepareCall.call(this, callConfig, signal, nextConfigure)
      if (!options.cotGuard || typeof prepared?.stream !== 'function') return prepared
      return { ...prepared, stream: (request) => guardedStream((options) => prepared.stream(options), request) }
    }
    target.prepareCall = patchedPrepareCall
    if (target.prepareCall !== patchedPrepareCall) {
      throw new Error('max-effort: llm.prepareCall did not accept the request override')
    }
    ctx.effect(() => () => {
      if (target.prepareCall === patchedPrepareCall) target.prepareCall = originalPrepareCall
    })
  }
}

/** Clamp a config number to a finite non-negative value, else the default. */
function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * The transient retry hint. It travels in the provider request only: the agent
 * loop built the durable history before this point, so nothing here is logged.
 */
function nudgeMessage(text) {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context' },
  }
}
