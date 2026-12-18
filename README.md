# KV cache guard

[Tests](https://github.com/dsh-plugin-works/dsh-kv-guard/actions/workflows/test.yml) · [DSH Plugin Works](https://github.com/dsh-plugin-works) · [MIT licensed](LICENSE)

Alerts when a conversation request changes the prompt prefix that a provider's KV cache could otherwise reuse.

The plugin watches the final provider-neutral request at DSH's `llm/stream` boundary. For each session and cache route it keeps the previous prompt snapshot. A normal next turn — new user input, assistant output, tool results, appended runtime context, or an ordinary incremental system-prompt update — extends that snapshot and is silent. A request that rewrites an earlier block raises a warning above the composer.

## Install

Built and tested with DeepSeek Harness 0.3.0-rc.4.

```sh
git clone https://github.com/dsh-plugin-works/dsh-kv-guard.git
```

In DSH, open **Plugins** → **Add plugin** and install the cloned directory as a local plugin. The package name is `@local/dsh-kv-guard`.

## What triggers an alert

The prompt is compared as ordered blocks: effective system field → tool declarations → conversation messages. Before comparison, the guard applies DSH's provider-neutral tool-update projection, so in-history tool additions are not misreported as rewrites.

- **System prompt change:** the leading system text or one of its named sections changed, or a dynamic system update replaced an earlier system block. The warning names the affected `source.sections` when DSH recorded them.
- **Tool prefix change:** a tool schema was added, removed, reordered, or edited ahead of previously cached message history. The warning names the tool.
- **History rewrite:** an earlier user, assistant, tool, developer, runtime-context, or system-update block differs from the previous request. The expanded warning shows short before/now excerpts centered on the first textual difference and names the first differing block. If only non-display state (for example assistant replay metadata) changed, the comparison is omitted rather than repeating identical text.
- **Truncation:** the new request ends before the old prompt's tail and therefore no longer matches all of it.
- **DeepSeek folded-system case:** when the active DeepSeek adapter model lacks `systemPromptUpdate: 'in-history'`, DSH's serializer folds every system message into one leading `system` field. A later dynamic system update therefore changes the cached head and is reported even though the raw message log only appended text.

### Deliberate non-alerts

- The first request for a session/route sets the baseline.
- The same request retried in place, or any request that is an append-only extension, is silent.
- Changing provider or model, reloading the adapter, or opening another session uses an independent baseline.
- Requests with a `purpose` (session titles, compaction summaries) and hand-built one-shots outside a session's system-prompt-led conversation are ignored.
- With `ignoreCompaction: true` (default), `compaction/*` events between observations — automatic/manual compaction and tool-result pruning — are treated as intentional cache resets, not alerts. The next baseline still advances, so a plugin rewrite after that is caught.

## Using it

After installation, the **KV cache guard** warning appears in the composer's full-width input dock (above the input card) only when an alert exists. It shows the first changed prompt component and an approximate count of unmatched cached tokens. **Details** expands the explanation, changed section/tool names, before/now excerpts, and the estimate note. **Dismiss** acknowledges through the Host so other open views of the same session drop the alert too. Only the newest retained alert is displayed; older alerts are superseded.

Alerts are also written to the Host logger with the session, route, brief reason, and approximate token count. Prompt excerpts are not written to the log.

## Configuration

Override the row's `config` in the profile patch layer; values survive bundle upgrades.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Inspect eligible requests and record alerts. |
| `ignoreCompaction` | `true` | Suppress alerts caused by `compaction/*` resets. Set `false` to see them as ordinary prefix rewrites. |
| `minimumLostTokens` | `0` | Ignore alerts whose approximate unmatched-prefix size is below this many tokens. |
| `maxAlertsPerSession` | `8` | Maximum retained alerts per session. |

For example:

```yaml
- id: kv-guard
  name: '@local/dsh-kv-guard'
  config:
    enabled: true
    ignoreCompaction: true
    minimumLostTokens: 25
    maxAlertsPerSession: 12
```

## How it works

- **Host** (`index.js`): wraps the `llm/stream` waterfall, resolves the exact model through `ctx.llm.resolveModelInfo()`, identifies the active adapter family defensively, reads new `compaction/*` events from the owning Session, and delegates every stream untouched. Inspection failures are contained and never block the model call. When the optional `connection` service is present it registers `POST /api/kv-guard` with `state` and `dismiss` endpoints.
- **Pure guard** (`lib/prefix-guard.js`, `lib/guard.js`): deterministic canonicalization, tool-update projection, prefix comparison, bounded alert state, and dismissal. No DSH imports, so it is covered by `node --test`.
- **Client** (`client.js`): an imperative `window.__ModuleLoader__` factory that registers locale strings and a `conversation.input.dock` entry. It polls the Host endpoint every 750 ms only while mounted, cancels on unmount/session change, and uses only theme-token styling and React's `createElement` (no Harness Client package import).
- **State:** baselines, alerts, and dismissal live only in Host memory. Nothing is appended to the Session log, no tools are added, no provider request is rewritten, and no prompt context is injected. The guard cannot itself bust the cache.

## Limits

- This is structural detection, not byte-exact provider-wire caching. The tokenizer, provider-side cache TTL, batching, routing, and actual cache-hit accounting are not known to the guard. Token estimates assume roughly four characters per token and are rounded and labeled approximate.
- File/image request projections and every future adapter's serializer are not replicated. The shipped DeepSeek and pi-ai system-update behaviors and the provider-neutral tool projection are handled.
- Attribution identifies the changed block and, when DSH recorded it, the affected system section or tool. It does not name the plugin package because the final request no longer carries that provenance.
- Only ordinary `llm/stream` conversation calls with a `sessionId` are observed. Hand-built calls without a session, streaming calls made outside the LLM service, or calls short-circuited before `llm/stream` do not participate.
- Alert history is not durable and is capped (up to 200 tracked session states with oldest-inserted eviction, then `maxAlertsPerSession` per session). A Host restart or plugin reload starts fresh baselines.

## Development

Run the unit tests with:

```sh
npm test
```

The bundle was written against the live packaged DeepSeek Harness 0.3.0-rc.4 profile API. The tool-update projection is adapted from `@deepseek-ai/dsh-llm` 0.3.0-rc.4's pure `projectToolUpdates` implementation (MIT).

## License

MIT — see [LICENSE](LICENSE).
