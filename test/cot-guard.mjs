// Cot-guard regression tests: history projection, repetition folding, replay
// signature synchronization, and the live chunk guard inside `prepareCall`.
//
// Run with `node test/cot-guard.mjs` (wired into `npm test`).

import assert from 'node:assert/strict'
import {
  DEFAULTS,
  cleanReasoning,
  cleanReasoningSignature,
  cleanReplayState,
  guardStream,
  periodicSuffixLength,
  projectMessages,
} from '../lib/cot.js'
import { apply } from '../index.js'

const LOOP = ['让me 做。', '让me 执行。', '让me 检查。', '**好。**', '让me 实现。']
const HEAD = '先核对 STATE 与 CLAIMS 的差异，再决定下一步。\n\n'

/** A looped reasoning body in the shape seen on the poisoned ollama session. */
function loopBody(lines = 600) {
  return HEAD + Array.from({ length: lines }, (_, index) => LOOP[index % LOOP.length]).join('\n\n')
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function userMessage(id, kind, text = 'hi') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind } }
}

function ollamaReplay(text) {
  return {
    response: {
      kind: 'pi-ai',
      version: 2,
      api: 'openai-responses',
      provider: 'ollama',
      model: 'deepseek-v4.1-flash:1017',
      responseId: 'resp_1',
      stopReason: 'toolUse',
    },
    blocks: [
      {
        type: 'reasoning',
        thinkingSignature: JSON.stringify({
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: text,
          summary: [{ text }],
        }),
      },
      { type: 'text', textSignature: 'msg_1' },
      { type: 'tool-call' },
    ],
  }
}

function modelMessage(id, { provider = 'ollama', model = 'deepseek-v4.1-flash:1017', content, replayState }) {
  return {
    id,
    role: 'assistant',
    content,
    source: { kind: 'model', provider, model, ...(replayState === undefined ? {} : { replayState }) },
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function streamOf(chunks) {
  return (async function* emit() {
    for (const chunk of chunks) yield chunk
  })()
}

// --- cleanReasoning ------------------------------------------------------
{
  const body = loopBody()
  const cleaned = cleanReasoning(body)
  assert.ok(cleaned.removed > body.length / 2, `loop folded: removed ${cleaned.removed}/${body.length}`)
  assert.ok(cleaned.text.startsWith(HEAD), 'informational head survives')
  assert.ok((cleaned.text.match(/让me 做。/g) ?? []).length <= 5, 'the loudest sentence is folded')
  assert.equal(cleanReasoning(cleaned.text).text, cleaned.text, 'folding is idempotent')

  const prose = '第一，检查 bank 是否一致。\n第二，核对 PT 与真机字节。\n第三，记录结论。'
  const untouched = cleanReasoning(prose)
  assert.equal(untouched.text, prose, 'normal reasoning is untouched')
  assert.equal(untouched.removed, 0)

  const snippet = 'function f() {\n  return 1\n}\n'
  assert.equal(cleanReasoning(snippet.repeat(3)).text, snippet.repeat(3), 'a snippet quoted three times stays')
  assert.equal(cleanReasoning('}\n'.repeat(60)).text, '}\n'.repeat(60), 'punctuation-only lines are never folded')
}

// --- periodicSuffixLength -------------------------------------------------
{
  assert.equal(periodicSuffixLength('ab'.repeat(40)), 80, 'period-2 suffix extends over the whole run')
  assert.ok(periodicSuffixLength('让me 做。'.repeat(20)) >= 32, 'CJK suffix detected')
  assert.equal(periodicSuffixLength('unique line here\n'.repeat(3)), 0, 'short suffix is not a loop')
}

// --- cleanReasoningSignature ---------------------------------------------
{
  const before = 'loop text'
  const after = 'loop'
  const signature = JSON.stringify({ type: 'reasoning', id: 'rs_1', encrypted_content: before, summary: [{ text: before }] })
  const rewritten = JSON.parse(cleanReasoningSignature(signature, before, after))
  assert.equal(rewritten.encrypted_content, after)
  assert.equal(rewritten.summary[0].text, after)
  assert.equal(rewritten.id, 'rs_1', 'opaque ids survive')
  assert.equal(cleanReasoningSignature('reasoning_content', before, after), 'reasoning_content', 'field-name signature is not JSON')
  assert.equal(
    cleanReasoningSignature(JSON.stringify({ encrypted_content: 'ciphertext' }), before, after),
    undefined,
    'a signature that cannot be made consistent signals degradation',
  )
}

// --- projectMessages: the poisoned shape ----------------------------------
{
  const oldLoop = loopBody()
  const currentLoop = loopBody(300)
  const messages = [
    userMessage('u1', 'user', '继续目标'),
    modelMessage('a1', {
      content: [
        { type: 'reasoning', text: oldLoop },
        { type: 'text', text: 'completed a step' },
        { type: 'tool-call', id: 'call_1', name: 'noop', arguments: '{}' },
      ],
      replayState: ollamaReplay(oldLoop),
    }),
    { id: 't1', role: 'tool', content: [{ type: 'text', text: 'done' }], source: { kind: 'tool', callId: 'call_1' } },
    userMessage('g1', 'goal', '<goal_round>step 2</goal_round>'),
    modelMessage('a2', {
      content: [{ type: 'reasoning', text: currentLoop }, { type: 'tool-call', id: 'call_2', name: 'noop', arguments: '{}' }],
      replayState: ollamaReplay(currentLoop),
    }),
    modelMessage('a3', { content: [{ type: 'reasoning', text: 'a dead round with no visible output' }] }),
  ]
  const frozen = deepFreeze(structuredClone(messages))
  const { messages: projected, stats } = projectMessages(frozen, {})

  assert.equal(projected.length, 5, 'dead round omitted')
  const [u1, a1, tool, goal] = projected
  assert.equal(u1, frozen[0], 'untouched user message keeps identity')
  assert.equal(tool, frozen[2], 'untouched tool message keeps identity')
  assert.equal(a1.content.length, 2, 'completed-turn reasoning stripped')
  assert.deepEqual(
    a1.content.map((block) => block.type),
    ['text', 'tool-call'],
    'text and tool call survive stripping',
  )
  assert.equal(a1.source.replayState, undefined, 'completed-turn replay state dropped')
  assert.equal(goal, frozen[3], 'untouched goal anchor keeps identity')

  const current = projected[4]
  assert.ok(current.content[0].text.length < currentLoop.length, 'current-turn loop folded')
  const replay = current.source.replayState
  const signature = JSON.parse(replay.blocks[0].thinkingSignature)
  assert.equal(signature.encrypted_content, current.content[0].text, 'signature text matches the folded block')
  assert.equal(signature.summary[0].text, current.content[0].text, 'summary text matches the folded block')

  assert.equal(stats.deadRoundsDropped, 1)
  assert.equal(stats.reasoningStripped, 1)
  assert.equal(stats.reasoningCleaned, 2, "both looped blocks folded (the old one is then stripped)")

  // The frozen input was not mutated.
  assert.equal(frozen[1].content.length, 3)
  assert.ok(frozen[1].source.replayState !== undefined)
}

// --- provider exemption and cross-provider signatures ---------------------
{
  const loop = loopBody(200)
  const signed = modelMessage('d1', {
    provider: 'deepseek',
    content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'ok' }],
    replayState: { blocks: [{ type: 'reasoning', thinkingSignature: 'sig' }] },
  })
  const out = projectMessages([userMessage('u', 'user'), userMessage('g', 'goal'), signed], {})
  assert.equal(out.messages[2], signed, 'opaque signed provider is passed through untouched')
  const account = modelMessage('d2', {
    provider: 'deepseek-account',
    content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'ok' }],
  })
  const titled = projectMessages([userMessage('u', 'user'), userMessage('g', 'goal'), account], {})
  assert.equal(titled.messages[2], account, 'the prefixed official route is covered by the same exemption')
}

// --- a signature that cannot be synchronized is dropped, not kept lying ---
{
  const loop = loopBody(200)
  const message = modelMessage('a', {
    content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'ok' }],
    replayState: {
      response: { kind: 'pi-ai', version: 2 },
      blocks: [{ type: 'reasoning', thinkingSignature: JSON.stringify({ encrypted_content: 'ciphertext' }) }, { type: 'text' }],
    },
  })
  const { messages: projected, stats } = projectMessages([userMessage('u', 'user'), userMessage('g', 'goal'), message], {})
  const kept = projected[2]
  assert.equal(kept.content[0].text.length < loop.length, true)
  assert.equal(kept.source.replayState, undefined, 'inconsistent signature dropped with its envelope')
  assert.equal(stats.signaturesDropped, 1)
}

// --- qoder/completions: field-name signature is preserved -----------------
{
  const loop = loopBody(200)
  const message = modelMessage('q1', {
    provider: 'qoder',
    content: [{ type: 'reasoning', text: loop }, { type: 'tool-call', id: 'c', name: 'n', arguments: '{}' }],
    replayState: {
      response: { kind: 'pi-ai', version: 2, api: 'openai-completions' },
      blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'tool-call' }],
    },
  })
  const { messages: projected } = projectMessages([userMessage('u', 'user'), userMessage('g', 'goal'), message], {})
  const kept = projected[2]
  assert.ok(kept.content[0].text.length < loop.length)
  assert.equal(kept.source.replayState.blocks[0].thinkingSignature, 'reasoning_content')
}

// --- no anchor: only the newest assistant message keeps its reasoning -----
{
  const loop = loopBody(120)
  const first = modelMessage('a1', { content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'one' }] })
  const last = modelMessage('a2', { content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'two' }] })
  const { messages: projected } = projectMessages([first, last], {})
  assert.equal(projected[0].content.length, 1, 'older reasoning stripped without an anchor')
  assert.equal(projected[1].content.length, 2, 'newest assistant message keeps its reasoning')
}

// --- switches -------------------------------------------------------------
{
  const loop = loopBody(200)
  const message = modelMessage('a', { content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'ok' }] })
  const { messages: projected } = projectMessages([userMessage('u', 'user'), userMessage('g', 'goal'), message], {
    collapseRepeats: false,
    dropDeadRounds: false,
  })
  assert.equal(projected[2].content[0].text, loop, 'collapseRepeats=false leaves text alone')
}

// --- guardStream: reasoning-only stop becomes EMPTY_RESPONSE --------------
{
  const reasoning = '让me 想一下。'
  const triggers = []
  const source = streamOf([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'usage', usage: { input: 1, output: 1 } },
    {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: { response: { kind: 'pi-ai' }, blocks: [{ type: 'reasoning', thinkingSignature: reasoning }] },
    },
  ])
  const chunks = await collect(guardStream(source, { onTriggered: (kind) => triggers.push(kind) }))
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE')
  assert.ok(!finish.replayState, 'rejected attempt carries no replay state')
  assert.deepEqual(triggers, ['empty-response'])
}

// --- guardStream: a normal text answer passes through ---------------------
{
  const source = streamOf([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'hello' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const chunks = await collect(guardStream(source))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
}

// --- guardStream: looped reasoning + tool call is cleaned, call survives ---
{
  const loop = loopBody(300)
  const chunks = []
  const source = streamOf([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    ...loop.match(/.{1,40}/gs).map((text) => ({ type: 'reasoning-delta', index: 0, text })),
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: loop } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'noop', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'noop', arguments: '{}' } },
    { type: 'usage', usage: { input: 1, output: 1 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: ollamaReplay(loop) },
  ])
  const out = await collect(guardStream(source))
  const reasoningEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
  assert.ok(reasoningEnd.block.text.length < loop.length, 'persisted reasoning is folded')
  assert.ok(reasoningEnd.block.text.startsWith(HEAD), 'informational head kept')
  const toolEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnd.block.id, 'call_1', 'tool call survives the guard')
  const finish = out.at(-1)
  assert.equal(finish.reason.kind, 'stop', 'a response with a tool call is not rejected')
  const signature = JSON.parse(finish.replayState.blocks[0].thinkingSignature)
  assert.equal(signature.encrypted_content, reasoningEnd.block.text, 'replay signature follows the folded text')
  assert.equal(signature.summary[0].text, reasoningEnd.block.text)
}

// --- guardStream: runaway loop with no visible content aborts early -------
{
  let closed = false
  const text = 'ab'.repeat(4000)
  const source = (async function* emit() {
    try {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text }
      // A stuck adapter would keep streaming here.
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      closed = true
    }
  })()
  const chunks = await collect(guardStream(source, { repetitionAbortChars: 500, repetitionMinChars: 100 }))
  assert.equal(chunks.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
  assert.equal(closed, true, 'the underlying stream was closed')
}

// --- guardStream: a suppressed loop aborts once the budget is spent ------
{
  const loop = loopBody(1200)
  let closed = false
  const chunks = loop.match(/[\s\S]{1,120}/g).map((text) => ({ type: 'reasoning-delta', index: 0, text }))
  const source = (async function* emit() {
    try {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      for (const chunk of chunks) yield chunk
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: loop } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      closed = true
    }
  })()
  const out = await collect(guardStream(source, { repetitionAbortChars: 1500, repetitionMinChars: 300 }))
  assert.equal(out.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
  assert.equal(closed, true, 'the stuck stream was closed at the budget, not after the whole block')
}

// --- apply(): effort seam + projection + retry nudge ----------------------
{
  const model = {
    provider: 'ollama',
    id: 'deepseek-v4.1-flash:1017',
    name: 'deepseek',
    reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' },
  }
  const seen = []
  const disposers = []
  let answer = 'empty'
  const raw = {
    async resolveModelInfoFor() {
      return model
    },
    async normalizeModelInfo(_registration, _model, resolved) {
      return resolved
    },
    async prepareCall(config, _signal, configure) {
      const { provider, model: modelId, ...controls } = config
      const chosen = configure === undefined ? controls : configure(controls, model)
      return {
        config: { provider, model: modelId, ...chosen, reasoningEffort: chosen.reasoningEffort ?? 'high' },
        adapterDefaults: {},
        stream(request) {
          seen.push(request)
          if (answer === 'empty') {
            const reasoning = '让me 想一下。'
            return streamOf([
              { type: 'block-start', index: 0, blockType: 'reasoning' },
              { type: 'reasoning-delta', index: 0, text: reasoning },
              { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
              { type: 'finish', reason: { kind: 'stop' } },
            ])
          }
          return streamOf([
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: 'ok' },
            { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        },
      }
    },
  }
  const view = new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.original')) return target
      return Reflect.get(target, prop, receiver)
    },
  })
  const ctx = {
    llm: view,
    logger: { warn() {} },
    emit() {},
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }
  apply(ctx, {})

  const loop = loopBody(120)
  const request = {
    provider: 'ollama',
    model: 'deepseek-v4.1-flash:1017',
    messages: [
      userMessage('u1', 'user'),
      modelMessage('a1', { content: [{ type: 'reasoning', text: loop }, { type: 'text', text: 'old' }] }),
      userMessage('g1', 'goal'),
      modelMessage('dead', { content: [{ type: 'reasoning', text: 'nothing' }] }),
    ],
  }
  const first = await ctx.llm.prepareCall({ provider: 'ollama', model: 'deepseek-v4.1-flash:1017' })
  assert.equal(first.config.reasoningEffort, 'max', 'the call still goes out at max')
  const firstChunks = await collect(first.stream(request))
  assert.equal(firstChunks.at(-1).reason.failure?.code, 'EMPTY_RESPONSE')

  // The retry of the identical request receives exactly one transient nudge.
  answer = 'text'
  const second = await ctx.llm.prepareCall({ provider: 'ollama', model: 'deepseek-v4.1-flash:1017' })
  const secondChunks = await collect(second.stream(request))
  assert.equal(secondChunks.at(-1).reason.kind, 'stop')
  const retryRequest = seen.at(-1)
  const last = retryRequest.messages.at(-1)
  assert.equal(last.role, 'user')
  assert.equal(last.source.kind, 'runtime-context')
  assert.match(last.content[0].text, /立即执行/)
  assert.equal(retryRequest.messages.filter((message) => message.source.kind === 'runtime-context').length, 1)
  assert.equal(seen.at(-1).messages.some((message) => message.id === 'dead'), false, 'dead round omitted from the request')
  const oldAssistant = seen.at(-1).messages.find((message) => message.id === 'a1')
  assert.equal(oldAssistant.content.length, 1, 'projection applies to the real dispatch request')

  for (const dispose of disposers) dispose()
}

// --- projectHistory=false leaves messages untouched -----------------------
{
  const model = { provider: 'ollama', id: 'm', name: 'm', reasoning: { efforts: [{ id: 'off' }, { id: 'max' }], defaultEffort: 'off' } }
  const seen = []
  const raw = {
    async normalizeModelInfo(_registration, _model, resolved) {
      return resolved
    },
    async prepareCall(config, _signal, configure) {
      const { provider, model: id, ...controls } = config
      const chosen = configure === undefined ? controls : configure(controls, model)
      return {
        config: { provider, model: id, ...chosen },
        adapterDefaults: {},
        stream(request) {
          seen.push(request)
          return streamOf([{ type: 'finish', reason: { kind: 'stop' } }])
        },
      }
    },
  }
  const view = new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.original')) return target
      return Reflect.get(target, prop, receiver)
    },
  })
  const ctx = { llm: view, logger: { warn() {} }, emit() {}, effect: (callback) => callback() }
  apply(ctx, { projectHistory: false, streamGuard: false })
  const messages = [userMessage('u', 'user'), modelMessage('a', { content: [{ type: 'reasoning', text: 'x' }] })]
  const prepared = await ctx.llm.prepareCall({ provider: 'ollama', model: 'm' })
  await collect(prepared.stream({ provider: 'ollama', model: 'm', messages }))
  assert.equal(seen.at(-1).messages, messages, 'the original message array is dispatched untouched')
}

console.log('cot-guard: all assertions passed')