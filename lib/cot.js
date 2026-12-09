// lib/cot.js — chain-of-thought guards shared by the max-effort plugin.
//
// Three failures compound on a `max`-effort route:
//
// 1. A reasoning block can loop on a short phrase ("让me 做。让me 执行。…") for
//    thousands of characters and still end in a valid tool call. The Harness
//    treats a response with content blocks as non-empty, so the looped
//    reasoning is persisted and replayed on every later request — the model is
//    then trained by its own transcript to keep looping.
// 2. A reasoning-only response that ends in `stop` has no text and no tool
//    call, yet it is still persisted as a normal assistant message. Those dead
//    rounds replay as pure-thinking items and further condition the model.
// 3. Inside one turn, a `max` selection tends to resend the same context when
//    a step produces nothing, so the same wall is hit five times.
//
// This module is provider-neutral: it works on Harness messages/chunks and
// only rewrites data the adapter itself would replay (reasoning text and the
// pi-ai replay signature that embeds that text). Routing decisions live in
// index.js; nothing here mutates its input.

import { createHash } from 'node:crypto'

/** Terminal code the Harness retry policy treats as retryable. */
export const EMPTY_RESPONSE = 'EMPTY_RESPONSE'

/** Tunables shared by projection, stream guard, and tests. */
export const DEFAULTS = Object.freeze({
  // History projection.
  projectHistory: true,
  stripCompletedReasoning: true,
  dropDeadRounds: true,
  collapseRepeats: true,
  // Providers whose assistant signatures are cryptographic: rewriting thinking
  // text would invalidate the signature (DeepSeek Messages / Anthropic). Those
  // messages bypass the CoT projection entirely.
  keepReasoningProviders: ['deepseek'],
  // Repetition collapsing inside one reasoning block.
  repeatWindowChars: 4000,
  repeatKeep: 4,
  repeatMaxLineChars: 120,
  repeatMinLineChars: 4,
  // Stream guard.
  streamGuard: true,
  repetitionAbortChars: 6000,
  repetitionMinChars: 400,
  // Retry nudge.
  retryNudge: true,
  retryNudgeTtlMs: 5 * 60 * 1000,
  retryNudgeText:
    '上一轮思考没有产出任何正文或工具调用。请立即执行：需要工具就马上发起工具调用，否则直接给出最终答复。不要在思考里重复同一句话或同一步计划。',
})

const WORD_CHAR = /[\p{L}\p{N}]/u

/** Collapse whitespace and Markdown emphasis so `**让me 做。**` matches `让me 做。`. */
export function normalizeLine(line) {
  return line
    .trim()
    .replace(/\*\*|__|[*`]/g, '')
    .replace(/\s+/g, ' ')
}

/**
 * Collapse a reasoning block that repeats the same short line over and over.
 *
 * Only short lines (4..`repeatMaxLineChars`) that recur within
 * `repeatWindowChars` of their previous copy are folded, and the first
 * `repeatKeep` copies always survive. A line without a letter/number is never
 * folded, so code fences and punctuation-only lines are left alone.
 *
 * @param text - one reasoning block's text.
 * @param options - `repeatWindowChars`, `repeatKeep`, `repeatMaxLineChars`,
 *   `repeatMinLineChars`.
 * @returns `{ text, removed }`; `text` is the original string when nothing folded.
 */
export function cleanReasoning(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return { text, removed: 0 }
  const windowChars = options.repeatWindowChars ?? DEFAULTS.repeatWindowChars
  const keep = Math.max(1, options.repeatKeep ?? DEFAULTS.repeatKeep)
  const maxLine = options.repeatMaxLineChars ?? DEFAULTS.repeatMaxLineChars
  const minLine = options.repeatMinLineChars ?? DEFAULTS.repeatMinLineChars
  const lines = text.split('\n')
  const out = []
  const seen = new Map()
  let pos = 0
  let removed = 0
  for (const line of lines) {
    const norm = normalizeLine(line)
    let folded = false
    if (norm.length >= minLine && norm.length <= maxLine && WORD_CHAR.test(norm)) {
      const previous = seen.get(norm)
      if (previous !== undefined && pos - previous.pos <= windowChars) {
        previous.count += 1
        previous.pos = pos
        if (previous.count > keep) folded = true
      } else {
        seen.set(norm, { count: 1, pos })
      }
    }
    if (folded) removed += line.length + 1
    else out.push(line)
    pos += line.length + 1
  }
  if (removed === 0) return { text, removed: 0 }
  return { text: out.join('\n'), removed }
}

/**
 * Length of the longest periodic suffix (`abab…`) that repeats a period of at
 * most `maxPeriod` characters at least `minRepeats` times. Catches single-line
 * loops that the line folder cannot see.
 *
 * @param text - reasoning text.
 * @param maxPeriod - longest period to consider.
 * @param minRepeats - minimum repeats for a positive result.
 * @returns the covered suffix length, or 0.
 */
export function periodicSuffixLength(text, maxPeriod = 64, minRepeats = 16) {
  if (typeof text !== 'string' || text.length === 0) return 0
  const limit = Math.min(maxPeriod, Math.floor(text.length / minRepeats))
  for (let period = 1; period <= limit; period += 1) {
    const span = period * minRepeats
    let start = text.length - span
    let periodic = true
    for (let offset = 0; offset < span; offset += 1) {
      if (text[start + offset] !== text[start + (offset % period)]) {
        periodic = false
        break
      }
    }
    if (!periodic) continue
    // Extend the confirmed period over the whole run, not just the probe window.
    const unit = text.slice(text.length - period)
    while (start - period >= 0 && text.slice(start - period, start) === unit) start -= period
    return text.length - start
  }
  return 0
}

/**
 * Rewrite the plaintext a pi-ai replay signature carries for one reasoning
 * block. Ollama's Responses route stores the reasoning item verbatim, with the
 * thinking text in `encrypted_content` and `summary[].text`; OpenAI's own
 * signatures are opaque and are left untouched.
 *
 * @param signature - the block's `thinkingSignature` string.
 * @param before - reasoning text as streamed.
 * @param after - cleaned reasoning text.
 * @returns the rewritten signature, `signature` when it carries no plaintext,
 *   or `undefined` when it could not be kept consistent with `after`.
 */
export function cleanReasoningSignature(signature, before, after) {
  if (typeof signature !== 'string' || signature.length === 0) return signature
  let item
  try {
    item = JSON.parse(signature)
  } catch {
    // A field-name signature such as "reasoning_content": the adapter replays
    // the block text directly, so the cleaned text is already authoritative.
    return signature
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return signature
  let touched = false
  const replace = (value) => {
    if (value === before) {
      touched = true
      return after
    }
    return value
  }
  const clean = (node) => {
    if (Array.isArray(node)) return node.map(clean)
    if (node === null || typeof node !== 'object') return node
    const result = {}
    for (const [key, value] of Object.entries(node)) {
      result[key] = typeof value === 'string' ? replace(value) : clean(value)
    }
    return result
  }
  const next = clean(item)
  if (!touched) return undefined
  return JSON.stringify(next)
}

/**
 * Project the outgoing message list so the model no longer reads its own
 * looped or empty reasoning, while leaving current-turn reasoning intact.
 *
 * Rules, in order, for every assistant/model message:
 * - a route in `keepReasoningProviders` is passed through unchanged;
 * - reasoning text has repeated short lines folded (at least `repeatKeep` copies survive);
 * - a replay signature is kept only when it can be made consistent with the
 *   folded text, otherwise the message degrades to provider-neutral history;
 * - reasoning before the current turn's last user/goal/retry anchor is dropped
 *   together with its replay state; qoder/completions and ollama/responses both
 *   accept that omission (probed), and signature-bound routes are exempted by
 *   `keepReasoningProviders` above;
 * - a message that ends up with no non-whitespace text and no tool call is a
 *   dead round and is omitted from the request.
 *
 * The input array and its messages are never mutated: modified messages are
 * shallow copies with fresh `content` arrays.
 *
 * @param messages - frozen boundary messages from the agent loop.
 * @param options - projection switches and repetition tunables.
 * @returns `{ messages, stats }` with counts for diagnostics.
 */
export function projectMessages(messages, options = {}) {
  const stats = {
    reasoningCleaned: 0,
    reasoningStripped: 0,
    deadRoundsDropped: 0,
    signaturesDropped: 0,
    charsSaved: 0,
  }
  if (!Array.isArray(messages) || messages.length === 0) return { messages, stats }
  const strip = options.stripCompletedReasoning ?? DEFAULTS.stripCompletedReasoning
  const dropDead = options.dropDeadRounds ?? DEFAULTS.dropDeadRounds
  const collapse = options.collapseRepeats ?? DEFAULTS.collapseRepeats
  const keepProviders = [...(options.keepReasoningProviders ?? DEFAULTS.keepReasoningProviders)]
  // `deepseek` covers the official route; `deepseek-account` / `deepseek-official`
  // are the same adapter behind another registration name.
  const keepReasoning = (provider) =>
    keepProviders.some((kept) => provider === kept || provider.startsWith(`${kept}-`))
  const anchor = findTurnAnchor(messages)
  const lastAssistant = lastAssistantIndex(messages)
  // Without a user/goal anchor, keep the newest assistant message intact so an
  // in-flight tool loop never loses the reasoning it is actively using.
  const currentStart = anchor >= 0 ? anchor : lastAssistant >= 0 ? lastAssistant : messages.length
  const out = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role !== 'assistant' || message.source?.kind !== 'model') {
      out.push(message)
      continue
    }
    if (keepReasoning(message.source.provider)) {
      out.push(message)
      continue
    }
    const oldTurn = index < currentStart
    let content = message.content
    let source = message.source
    let changed = false
    const folded = new Map()
    if (collapse) {
      const next = []
      for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
        const block = content[blockIndex]
        if (block?.type !== 'reasoning' || typeof block.text !== 'string') {
          next.push(block)
          continue
        }
        const cleaned = cleanReasoning(block.text, options)
        if (cleaned.text === block.text) {
          next.push(block)
          continue
        }
        folded.set(blockIndex, { before: block.text, after: cleaned.text })
        stats.reasoningCleaned += 1
        stats.charsSaved += cleaned.removed
        next.push({ ...block, text: cleaned.text })
        changed = true
      }
      content = next
    }
    if (changed && !oldTurn && source.replayState !== undefined) {
      const replay = cleanReplayState(source.replayState, folded)
      if (replay === source.replayState) {
        // Keep the original envelope object.
      } else if (replay === undefined) {
        source = withoutReplayState(source)
        stats.signaturesDropped += 1
      } else {
        source = { ...source, replayState: replay }
      }
    }
    if (oldTurn && strip) {
      const kept = content.filter((block) => block?.type !== 'reasoning')
      if (kept.length !== content.length) {
        stats.reasoningStripped += content.length - kept.length
        content = kept
        source = withoutReplayState(source)
        changed = true
      }
    }
    if (dropDead && (content.length === 0 || !hasVisibleContent(content))) {
      stats.deadRoundsDropped += 1
      continue
    }
    out.push(changed ? { ...message, content, source } : message)
  }
  return { messages: out, stats }
}

/**
 * Rewrite every folded reasoning block's replay signature.
 *
 * @param replayState - adapter-private replay envelope from the assistant source.
 * @param folded - `Map<blockIndex, {before, after}>` of changed reasoning blocks.
 * @returns the original envelope when nothing needed rewriting, a new envelope
 *   when every changed block was kept consistent, or `undefined` when at least
 *   one signature could not be rewritten and must be dropped.
 */
export function cleanReplayState(replayState, folded) {
  if (folded.size === 0) return replayState
  if (replayState === null || typeof replayState !== 'object' || Array.isArray(replayState)) {
    return replayState
  }
  const blocks = replayState.blocks
  if (!Array.isArray(blocks)) return replayState
  let nextBlocks
  let degraded = false
  for (const [index, change] of folded) {
    const block = blocks[index]
    if (block === null || typeof block !== 'object' || block.type !== 'reasoning') continue
    const signature = block.thinkingSignature
    if (signature === undefined) continue
    const cleaned = cleanReasoningSignature(signature, change.before, change.after)
    if (cleaned === undefined) {
      degraded = true
      break
    }
    if (cleaned === signature) continue
    nextBlocks ??= blocks.slice()
    nextBlocks[index] = { ...block, thinkingSignature: cleaned }
  }
  if (degraded) return undefined
  if (nextBlocks === undefined) return replayState
  return { ...replayState, blocks: nextBlocks }
}

/** True when the content has model-visible output (text or a tool call). */
export function hasVisibleContent(content) {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block?.type === 'tool-call') return true
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return true
  }
  return false
}

/** Index of the last user message that starts a model turn, or -1. */
function findTurnAnchor(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const kind = message.source?.kind
    if (kind === 'user' || kind === 'goal' || kind === 'retry') return index
  }
  return -1
}

/** Index of the last assistant message, or -1. */
function lastAssistantIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') return index
  }
  return -1
}

/** Copy of a model source without adapter replay metadata. */
function withoutReplayState(source) {
  if (source.replayState === undefined) return source
  return { kind: 'model', provider: source.provider, model: source.model }
}

/**
 * Stable identity of one request's projected history, used to recognise the
 * retry of a request this guard already rejected.
 *
 * @param request - Harness request options (`provider`, `model`, `messages`).
 * @returns a short digest string.
 */
export function requestDigest(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const tail = messages.slice(-4).map((message) => {
    const length = Array.isArray(message?.content)
      ? message.content.reduce((sum, block) => sum + (typeof block?.text === 'string' ? block.text.length : 0), 0)
      : 0
    return `${message?.role ?? '?'}:${message?.id ?? ''}:${length}`
  })
  const hash = createHash('sha1')
  hash.update([request?.provider, request?.model, messages.length, ...tail].join('|'))
  return hash.digest('hex')
}

/**
 * Wrap one adapter stream with the live guard.
 *
 * State is per attempt: the reasoning text forwarded so far per block index,
 * whether any text/tool call appeared, and whether a repetition trip already
 * fired. Once a block folds, the terminal `block-end` chunk is rewritten so the
 * persisted assistant message is clean even though the Web view saw the loop;
 * the finish chunk's replay signature is rewritten to match.
 *
 * @param source - the adapter's async iterable of Harness chunks.
 * @param options - stream-guard tunables plus a `triggered` callback invoked
 *   once when the stream is converted to `EMPTY_RESPONSE`.
 * @yields Harness stream chunks; synthesizes a terminal error finish when the
 *   attempt produced no visible content or looped past the abort budget.
 */
export async function* guardStream(source, options = {}) {
  let enabled = options.streamGuard ?? DEFAULTS.streamGuard
  const abortAfter = options.repetitionAbortChars ?? DEFAULTS.repetitionAbortChars
  const minChars = options.repetitionMinChars ?? DEFAULTS.repetitionMinChars
  const iterator = source[Symbol.asyncIterator]()
  const reasoning = new Map()
  const folded = new Map()
  /** Block index -> text length when its loop was detected and suppressed. */
  const suppressed = new Map()
  /** Block index -> text length at the last repetition check (throttles folding work). */
  const checked = new Map()
  let visible = false
  let drained = false
  try {
    while (true) {
      // A thrown adapter keeps its existing contract: the runtime normalizes it
      // into a terminal failure chunk, so it must not be swallowed here.
      const next = await iterator.next()
      if (next.done) {
        drained = true
        return
      }
      const chunk = next.value
      if (chunk === null || typeof chunk !== 'object') {
        yield chunk
        continue
      }
      try {
        switch (chunk.type) {
        case 'block-start': {
          if (chunk.blockType === 'reasoning') reasoning.set(chunk.index, '')
          else if (chunk.blockType === 'text' || chunk.blockType === 'tool-call') visible = true
          yield chunk
          break
        }
        case 'reasoning-delta': {
          const text = (reasoning.get(chunk.index) ?? '') + (typeof chunk.text === 'string' ? chunk.text : '')
          reasoning.set(chunk.index, text)
          const suppressedAt = suppressed.get(chunk.index)
          if (suppressedAt !== undefined) {
            // The loop is already being folded away; only stop the whole attempt
            // once the total repetition reaches the abort budget without any
            // actionable output.
            if (enabled && !visible && text.length - suppressedAt.at >= suppressedAt.remaining) {
              options.onTriggered?.('repetition-abort', {
                repeated: suppressedAt.repeated + (text.length - suppressedAt.at),
                chars: text.length,
              })
              yield emptyResponseChunk('reasoning kept repeating itself without producing text or a tool call')
              return
            }
            break
          }
          if (enabled && text.length >= (checked.get(chunk.index) ?? 0) + 256) {
            checked.set(chunk.index, text.length)
            const signal = repetitionSignal(text, minChars, options)
            if (signal.loop) {
              if (!visible && signal.repeated >= abortAfter) {
                options.onTriggered?.('repetition-abort', { repeated: signal.repeated, chars: text.length })
                yield emptyResponseChunk(
                  `reasoning repeated itself for ${signal.repeated} characters without producing text or a tool call`,
                )
                return
              }
              // Keep the call alive: the tool call it may still produce is worth
              // more than the tokens the rest of the loop costs, and the stored
              // reasoning is folded at block-end. Abort only if the loop keeps
              // going until the total repetition budget is spent.
              suppressed.set(chunk.index, {
                at: text.length,
                repeated: signal.repeated,
                remaining: Math.max(1, abortAfter - signal.repeated),
              })
              break
            }
          }
          yield chunk
          break
        }
        case 'text-delta': {
          if (typeof chunk.text === 'string' && chunk.text.trim() !== '') visible = true
          yield chunk
          break
        }
        case 'tool-call-delta': visible = true
        // falls through
        case 'block-end': {
          if (chunk.type === 'block-end') {
            if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && chunk.block.text.trim() !== '') visible = true
            else if (chunk.block?.type === 'tool-call') visible = true
            else if (chunk.block?.type === 'reasoning') {
              const text = chunk.block.text ?? reasoning.get(chunk.index) ?? ''
              const cleaned = cleanReasoning(text, options)
              if (cleaned.text !== text) {
                folded.set(chunk.index, { before: text, after: cleaned.text })
                yield { ...chunk, block: { ...chunk.block, text: cleaned.text } }
                break
              }
            }
          }
          yield chunk
          break
        }
        case 'finish': {
          const reason = chunk.reason
          if (
            enabled &&
            reason?.kind === 'stop' &&
            !visible
          ) {
            options.onTriggered?.('empty-response', { chars: sumText(reasoning) })
            yield emptyResponseChunk('reasoning finished without producing text or a tool call')
            return
          }
          const replayState = rewriteFinishReplay(chunk.replayState, folded)
          if (replayState === undefined) {
            const { replayState: _dropped, ...rest } = chunk
            yield rest
          } else if (replayState !== chunk.replayState) {
            yield { ...chunk, replayState }
          } else {
            yield chunk
          }
          drained = true
          return
        }
        default:
          yield chunk
      }
      } catch (error) {
        // A guard bug must not fail a provider request: report it, stop
        // guarding this attempt, and forward the chunk untouched.
        enabled = false
        options.onGuardError?.(error)
        yield chunk
      }
    }
  } finally {
    if (!drained) {
      try {
        await iterator.return?.()
      } catch {
        // Closing a failed transport is best effort.
      }
    }
  }
}

/** Build the terminal failure chunk the loop turns into a retryable attempt. */
export function emptyResponseChunk(detail) {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message: `LLM returned no visible content: ${detail}`,
        code: EMPTY_RESPONSE,
      },
    },
  }
}

/**
 * Is the accumulated reasoning text already dominated by repetition?
 *
 * @param text - one reasoning block's text so far.
 * @param minChars - below this, nothing can trip.
 * @param options - repetition tunables.
 * @returns `{ loop, repeated }` where `repeated` estimates folded characters.
 */
export function repetitionSignal(text, minChars, options = {}) {
  if (typeof text !== 'string' || text.length < minChars) return { loop: false, repeated: 0 }
  const cleaned = cleanReasoning(text, options)
  const periodic = periodicSuffixLength(text)
  const repeated = Math.max(cleaned.removed, periodic)
  return { loop: repeated >= minChars, repeated }
}

/** Rewrite a finish chunk's replay blocks for folded reasoning. */
function rewriteFinishReplay(replayState, folded) {
  if (folded.size === 0) return replayState
  return cleanReplayState(replayState, folded)
}

/** Sum text length across tracked reasoning blocks. */
function sumText(tracked) {
  let total = 0
  for (const text of tracked.values()) total += text.length
  return total
}