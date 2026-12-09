# dsh-max-effort

A DeepSeek Harness (DSH) Host bundle: **every model switch lands on the
highest reasoning effort that model advertises**, so picking Max never costs a
second click.

DSH 0.2.2 freezes a step's model selection before `agent/request`. This plugin
therefore sets the default at model-selection time and **never rewrites a
frozen request**; a late override is rejected by the runtime with
`use agent.model.select() before step preparation`.

## 中文速览

- **作用**：在 DSH 里切换模型时，自动选中该模型支持的最高思考强度（有 `max` 就是 Max，否则取最高档），标签也会直接显示，不用再点第二次。
- **安装**：DSH 侧边栏 **Plugins** 里安装 bundle，填 `github:kings0527/dsh-max-effort`；或让 agent 用 `plugin_manager` 的 `install_bundle` 安装这个地址。
- **装完**：刷新 GUI 一次（Ctrl+R），再切模型即可看到最高档。
- 仓库是私有时，那台电脑需要先有可用的 GitHub 凭据。

## Install on another computer

### From GitHub (recommended)

Open the sidebar **Plugins** page and install the bundle with this spec:

```
github:kings0527/dsh-max-effort
```

The full git URL works too: `git+https://github.com/kings0527/dsh-max-effort.git`.
If the `plugin_manager` tool is available in a session, the same thing is:

> Install the bundle `github:kings0527/dsh-max-effort` with `plugin_manager install_bundle`.

For a private repository, that machine's git must already be authenticated to
GitHub (HTTPS credential or SSH). Public repositories need no extra setup.

### From a clone

```sh
git clone https://github.com/kings0527/dsh-max-effort.git
```

Then install that directory as a bundle (Plugins page or
`plugin_manager install_bundle` with the absolute path).

### After installing

The plugin announces `llm/adapters-updated` after it patches the catalog, and
the client refreshes its model catalog on that notification. A page that was
already connected — including one that connected while DSH was still starting —
picks up the new defaults without a reload. Refresh once (Ctrl+R) only as a
fallback. Afterwards, switching models shows and stores the highest level.

The plugin appears as **Max Reasoning Default** / **思考强度默认最高**.

## Why

The composer model seat and the `/model` popup build a selection from the
clicked model's `reasoning.defaultEffort`. When that field is absent (the
pi-ai routes such as `zai-coding-cn` and `opencode-go` do not set one), the
selection carries no effort, the caption reads “Default”, and picking the
highest level costs a second click every time. DeepSeek advertises `high` as
its default, so Max takes the same extra click there.

The client fetches that catalog once per connection and caches it until a
registry notification arrives, so a page connected before the patch keeps the
pre-patch defaults; announcing the update is what closes that window.

## What it does

| Seam | Effect |
|---|---|
| `llm.normalizeModelInfo()` (default path) | The one normalization chokepoint behind the public model catalog, `resolveCallConfig` and `prepareCall`. Raising `reasoning.defaultEffort` there makes the catalog — and every model switch built from it — carry the highest effort, and lets `prepareCall` materialize it as an **adapter default** (`adapterDefaults.reasoningEffort`), so a defaulted level is never mistaken for a user-pinned one. |
| `llm.resolveModelInfoFor()` (fallback) | Used when that chokepoint is unavailable, or with `callDefault: false`: the resolution point behind the catalog and `resolveCallConfig`, raised the same way. |
| `llm.prepareCall()` (guard) | Always installed with `callDefault`. It passes a `ConfigureCall` that raises a call without an explicit `reasoningEffort` to the highest advertised effort — but only when the model's raised default is *not* already the highest, i.e. when the chokepoint above did not reach the call. In the normal case it stays silent and the Harness materializes the adapter default. It runs after step preparation froze the selection and before defaults/validation, so either way the logged header and the provider request carry the level; explicit efforts are preserved. |
| `llm/adapters-updated` | Tells connected clients to refetch the catalog after the patch, including a delayed repeat for a client that connects while the composition starts. |

Models with no reasoning metadata, or whose only level is `off`, are left
unchanged. For a model whose top level is `high` rather than `max`, the highest
advertised level is what gets selected.

## CoT guards

`max` makes a model think longer, and on long agent sessions that exposed three
compounding failures: reasoning that repeats one short sentence for thousands of
characters but still returns a valid tool call (so the loop is persisted and
replayed), reasoning-only turns that end in `stop` and become durable
pure-thinking rounds, and retries that resend the identical context after an
empty step. The plugin now guards all three from the one plugin-reachable point:
the `stream` handle returned by `prepareCall`.

1. **Outlet** — an attempt whose finish is `stop` but which produced no
   non-whitespace text and no tool call is rewritten to a retryable
   `EMPTY_RESPONSE`. `dsh-llm-retry` already retries that code, the failed
   attempt stays an `assistant/attempt`, and the next step's history never sees
   it.
2. **Stream** — a reasoning block that repeats short lines is folded. The
   authoritative `block-end` payload is rewritten before `BlockAssembler` stores
   it, and the pi-ai `thinkingSignature` is rewritten to match (ollama's
   Responses route keeps the thinking text verbatim in `encrypted_content` and
   `summary[].text`). A content-free attempt that keeps looping past
   `repetitionAbortChars` is closed and converted to `EMPTY_RESPONSE` instead of
   burning the rest of the token budget.
3. **Entrance** — outgoing messages are projected in memory only: reasoning from
   completed turns is dropped together with its replay state, and a message
   left with no text and no tool call is omitted. The current turn keeps its
   reasoning so an in-flight tool loop keeps its protocol. The session log and
   the Web history are never rewritten, so an already-poisoned session is
   cleaned on its next request instead of being abandoned.

A rejected attempt leaves a one-shot hint for its retry (keyed by the request's
message digest): the retry carries one extra transient user message telling the
model to act instead of re-planning. It is never persisted.

**Provider caveat.** A signature that is cryptographically bound to its thinking
text (the official DeepSeek Messages adapter) cannot be rewritten, so providers
listed in `keepReasoningProviders` bypass projection entirely (exact id or
`id-` prefix: `deepseek`, `deepseek-account`, `deepseek-official`).
`qoder`/completions and `ollama`/responses were probed with history that omits
`reasoning_content` and accept it, which is why completed-turn stripping is on
by default.

The guards never touch the effort seams: the header and the provider request
still carry the highest level, including on a retry.

A Session resumed from a log whose stored selection predates this plugin still
carries no effort. The catalog only labels it; the call path is what makes it
real. DSH 0.2.2 rejects a late effort change in `agent/request` (it fails the
turn with “use agent.model.select() before step preparation”), so the default
path raises `defaultEffort` inside `normalizeModelInfo` and `prepareCall`
materializes it as a defaulted control — exactly what the Harness does for a
model that ships a default level. The `prepareCall` configure fallback exists
for a release without that chokepoint.

## Implementation note

`ctx.llm` is a traceable proxy whose reads wrap every method in a second proxy,
so the overrides and their guards use `Symbol.for('cordis.original')` to reach
the raw service. Writing through the proxy also lands on the raw instance, but
the explicit target keeps the guard meaningful. On the default path the plugin
patches `llm.normalizeModelInfo` and leaves the `prepareCall` guard installed; a
release that drops `normalizeModelInfo` falls back to `resolveModelInfoFor` for
the catalog (the call guard keeps covering dispatch), and a release that drops
those too makes the plugin row fail at activation instead of silently reverting
to a cosmetic label.

## Selection timing

A model switch reaches `agent.model.select()` before step preparation, which is
the only point DSH accepts a new effort. A call with no stored effort is raised
inside the resolution/`prepareCall` path, after that point and before the header
is logged; because the header records it as an adapter default, the projection
keeps the selection effort-free instead of reading it back as a pin.

## Configuration

Every switch defaults to on. Override them in the profile patch when needed.

```yaml
- id: max-effort
  name: '@local/dsh-max-effort'
  config:
    catalogDefault: true      # advertise the highest effort as the model default
    callDefault: true         # lift effort-free calls to the highest effort
    cotGuard: true            # master switch for the CoT guards
    projectHistory: true      # project outgoing messages in memory
    stripCompletedReasoning: true  # drop completed-turn reasoning + replay state
    dropDeadRounds: true      # omit assistant messages with no text and no tool call
    collapseRepeats: true     # fold repeated short lines inside one reasoning block
    streamGuard: true         # guard the live chunk stream
    retryNudge: true          # nudge one retry after this guard rejected an attempt
    keepReasoningProviders: [deepseek]  # signed thinking that must not be rewritten
    repetitionAbortChars: 6000  # repeated characters tolerated in a content-free attempt
```

`catalogDefault: false` keeps the shipped catalog defaults; `callDefault: false`
stops lifting effort-free calls; `cotGuard: false` parks the CoT guards. The
obsolete `requestFallback` key is ignored.

Tuning that rarely needs touching: `repeatWindowChars` (default 4000),
`repeatKeep` (default 4 copies survive), `repeatMaxLineChars` (120),
`repetitionMinChars` (400), `retryNudgeText`, `retryNudgeTtlMs`.

## Test

```sh
npm test
```

No dependencies; plain Node ESM. `test/highest-effort.mjs` covers the effort
seams, `test/cot-guard.mjs` covers folding, signature synchronization, history
projection, dead-round removal, the stream guard and the retry nudge.

Diagnostics go to `/tmp/max-effort-debug.log` (`cot project`, `cot dispatch`,
`cot empty-response`, `cot repetition-abort`, `cot nudge`, `cot guard-error`).

## Uninstall

Disable or remove the bundle on the Plugins page. Updating the plugin code
requires a DSH restart to drop the previous module generation; a profile
change alone reloads the bundle through HMR.

## License

MIT
