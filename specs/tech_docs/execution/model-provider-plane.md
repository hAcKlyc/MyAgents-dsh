---
type: technical-architecture
status: implemented
module: model-provider-plane
updated: 2026-10-23
---

# Model Provider plane

## 1. Purpose and authority

This guide explains how a Host-selected Provider/model/API profile reaches the one DSH `ctx.llm` plane with request-scoped credentials. Current behavior is implemented by `packages/runtime-product/src/host-model.ts`, `host-settings.ts` and official composition. The canonical protocol owns the Host-to-Runtime profile and credential wire; each adapter owns its upstream HTTP request shape. The artifact-bound compatibility manifest owns supported API-family facts and adapter limits. The Host Product registry owns Provider and model availability.

## 2. Relationships

- **Owns:** Host profile validation/translation, active Provider binding, adapter selection, request-scoped credential context, model/utility/compaction request correlation and sanitized failures.
- **Depends on:** DSH `LlmRuntime`, the pinned official adapters, Host credential reverse port, Session configuration and optional Host canonical-web capability.
- **Consumed by:** the root and child AgentLoop, model selectors through Host policy, utility calls, compaction and route-dependent canonical web tools.
- **Does not own:** user Provider storage/UI, credentials, OAuth/login, the AgentLoop, tool policy, Provider availability claims or upstream API behavior.

## 3. One model service, two adapter owners

The official composition registers two deliberately different routes behind DSH `ctx.llm`:

| Route | Active implementation | API behavior |
| --- | --- | --- |
| `deepseek-official` | MyAgents `HostDeepSeekLlmAdapter` wrapping the official DSH DeepSeek adapter | fixed official DeepSeek route using its accepted `anthropic-messages` profile, DeepSeek-native streaming and Files/attachments |
| Host-declared ordinary API route | the pinned `@deepseek-ai/dsh-llm-pi-ai` adapter using in-memory `HostSettingsProvider`, with separately pinned/patched pi-ai `1.1.0` | Direct `anthropic-messages`, `openai-completions` or `openai-responses`, as selected by the Host profile; generic structured Provider content is retained |

The Host lock selects the accepted Runtime and adapter bytes. Admitted DeepSeek profile declarations
for `systemPromptUpdate: in-history` and `toolUpdate: addition-only | in-history` pass through the
native model definition and resolved call metadata to the AgentLoop. With `systemPromptUpdate`, changed system instructions
append in history; without it, the native loop updates the leading system message. Model capability
is never inferred from the Provider name, and undeclared input modalities default to text only. Ordinary API profiles accept either ordering of declared text/image modalities; array order is not a model-admission policy.
Real LlmRuntime/AgentLoop fixtures verify the resulting second-request wire using fake SSE and Host
credentials. They do not claim live Provider acceptance.

The configured API family is preserved. Anthropic-compatible profiles use Anthropic Messages; OpenAI Chat Completions and Responses profiles use their corresponding direct pi-ai transports. This Runtime does not route those families through the historical MyAgents Anthropic bridge when the installed adapter supports them.

The installed pi-ai package catalog is advisory and dormant until a Host profile is admitted. An enabled ordinary API Provider becomes eligible when the Host maps its declared protocol to one of the three installed families; no Runtime catalog or Provider/model whitelist participates. The pi-ai and DSH adapter content patches preserve Provider-owned Anthropic content through the same message stream and exact matching-route replay; they do not add a transport or model loop. A separate pi-ai source patch ports DSH's official six-transport optimization that retains tool-argument delta text while deferring repeated partial JSON parsing to terminal edges. It preserves final argument parsing and does not admit additional Product routes. The [pi-ai source authority](../../pi-ai/seam-evidence-v1.json) owns both ordered patches; their source tests are distinct from installed Runtime and live Provider acceptance.

The accepted Runtime admits a bounded Host model set in addition to the primary profile. `AgentCollaborationPolicy` resolves inheritance, fixed Host profile constraints or opt-in selection. Native child authority captures the delegated profile at the DSH publication boundary and uses the sending operation for continuations. Profile revisions disambiguate equal model names across Providers. The Host also supplies native depth/resource limits; it does not own a second child lifecycle.

The credential owner atomically replaces the whole preflighted binding set. Request scopes select
an exact binding, so multiple profiles may share a credential reference without overwriting each
other. Revocation is checked again when material returns and when a prepared request executes.
DeepSeek keeps immutable per-profile adapter options; pi-ai combines compatible models within a
route, requiring different route IDs when connection/credential/reasoning settings differ. The Host
still owns those route IDs and records. A policy or model map is never a secret store.

Ordinary API conversation updates are exact-model facts. Product places the five
`supportsMidConvoSystemMessages`, `supportsMidConvoToolChanges`,
`supportsMidConvoToolAdditions`, `supportsAdditionalTools` and `supportsToolSearch`
declarations in `models[].compat`; other wire compatibility remains on the route.
The [exact-model configuration seam](../../adr/0015-model-update-capabilities.md)
admits only the appropriate native protocol families and rejects these five fields
as route defaults. It feeds the official materialized model consumed by both
resolved capability metadata and the actual provider serializer. Explicit false
remains false, omission enables nothing on an uncatalogued model, and Responses
additional-tools does not imply tool-search. Models sharing a route and credential
can declare different capabilities; empty route compatibility is omitted so it
does not create a false connection conflict.

## 4. Admission and request flow

```text
Host non-secret profile + opaque credentialRef
  -> validate route/model identity, supported API family, base URL and structural capability fields
  -> preflight credential binding through Host reverse port
  -> translate non-DeepSeek profile into in-memory DSH settings
  -> atomically activate at Session/config admission
  -> freeze profile revision into operation birth
  -> create one credential scope for each root/child model, utility, manual-compaction or DeepSeek WebSearch request
  -> hold scope across iterator creation, every stream read and cleanup
  -> sanitize failures and release scope
```

The Runtime never persists the API key. `HostSettingsProvider` contains non-secret route data only. A failed coordinated configuration apply restores the previous settings and credential binding.

## 5. Route-dependent web behavior

All canonical web definitions enter the canonical `ctx.tools` pipeline. When the Host canonical-web
capability is present, native `web_search` uses `host/tool/execute`, including DeepSeek server search at the fixed
official Anthropic endpoint. Without it, the explicit direct profile retains Runtime-owned
DeepSeek search. Native `web_fetch` always uses the Runtime safe-HTTP content converter and
does not invoke the legacy Host utility-model summary. The Host selects canonical Search by API family:
`anthropic-messages` uses the nested Messages request with `web_search_20250305`; a standalone
Provider Search endpoint is used only when an explicit backend exists. The full compatibility,
uncertainty and network ownership rules live in [Web/network](../boundaries/web-and-network.md).

Host canonical-web availability is optional and independent of model admission. A missing backend, stale operation authority, reverse-request failure or invalid Host result fails only the individual Web tool call. None creates an ambient Runtime network path.

Provider-owned tools executed inside a model request are a separate observation class. Their call and
result blocks remain in the one durable DSH assistant stream and project as protocol
`provider_tool`; they never claim canonical ToolRuntime admission, permission or Hooks and never
drive root loading or terminal truth.

The paired pi-ai seam preserves generic `tool_result` when its ID matches an observed server/MCP
call in that response. It retains opaque raw content and exact matching-route replay; it does not
interpret provider text as a local Tool result or normalize it into canonical WebSearch citations.
Client/unrelated results remain outside this Provider observation path. Deterministic source/build/SSE fixtures cover that boundary; installed Runtime bytes change
only through the artifact builder.

## 6. Current capabilities and limits

The error boundary keeps the image-offload code and validated occurrence count so DSH can recover
from a model image budget limit. Local model image preparation failures use a fixed attachment
diagnostic. Provider response messages, image paths and raw causes stay inside their owners.

- Child model selection uses the admitted Host collaboration policy and native child authority. The root-operation profile remains a separate lineage fact; each request revalidates the selected child profile against current Host authorization.

These are implementation facts, not a claim that every Provider implements every optional server tool. Host policy exposes enabled ordinary API Providers and their current models; supported-family execution is independent of optional Provider capabilities.

## 7. Architecture-correct change path

Prefer an installed DSH/public adapter that natively supports the Host-selected API family. Add translation only for the non-secret configuration needed by that adapter, keep credentials behind the reverse port, and preserve request scope across streaming cleanup. If an API family is genuinely unsupported, any bridge must be a separately owned adapter in the same `ctx.llm` plane—not a second Agent SDK or hidden Host transcript. Record representative deterministic/live evidence without turning it into a Provider/model gate.

## 8. Verification and implementation map

| Concern | Source or evidence |
| --- | --- |
| Profile validation, translation and request scope | `packages/runtime-product/src/host-model.ts` |
| In-memory settings owner | `packages/runtime-product/src/host-settings.ts` |
| Adapter composition | `packages/runtime-product/src/composition.ts` |
| Credential reverse implementation | `packages/host-ports/src/credential-provider.ts` |
| Family compatibility facts and limits | `packages/artifact-verifier/src/integration-compatibility.ts` |
| Upstream request and Provider-content conformance | `tests/pi-ai-provider-conformance.unit.test.ts`, `specs/pi-ai/seam-evidence-v1.json`, official Provider composition/profile tests |
| DSH adapter patch authority | `specs/dsh/seam-decisions-v1.json`, ADR 0011 |
| Product route evidence | Host policy/conformance plus representative packed/native/live Provider campaigns |

Provider requests may receive `providerNetwork` with credential material. The existing
credential AsyncLocalStorage scope freezes that Host-selected policy, gates access on resolved and
current authority, and releases request-owned proxy pools when the model iterator exits. Scope
revocation prevents later network admission. Main, child and utility requests use their existing
model authority; network settings do not enter profile identity or durable context. Ordinary
network and Shell follow the Host general launch snapshot. See [Web/network](../boundaries/web-and-network.md).
