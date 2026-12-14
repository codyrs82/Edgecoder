# Prompt cache affinity

A coding session sends nearly the same prompt on every model call: the system prompt, the tools,
the repo context and every earlier turn, plus a little that is new. A host that ran the session's
previous call still holds that prefix's KV cache, so it reads only the new part. Any other host
reads all of it again. On a local Ollama (`qwen3.5:9b`, Apple silicon, `scripts/bench/prompt-cache-prefill.ts`):

| Call | Prompt tokens | Prefill |
| --- | --- | --- |
| Turn 1 (cold) | 3,421 | 12.7 s |
| Turn 2 on the same host (prefix cached) | 3,454 | 0.8 s |
| Turn 2 on a host without the cache | 3,452 | 13.0 s |

Before this, nothing kept a session on one host: each call went wherever locality or best fit
sent it, so most turns paid the full prefill again. Prompt cache affinity sends a conversation's
next call back to its last host when that host can take it now.

## Cache keys (callers)

Every network model call of one conversation carries the same `cacheKey` on
`POST /inference/submit`. The key is an HMAC-SHA256 of the conversation's id under a secret the
coordinator never sees (`PROMPT_CACHE_KEY_SECRET`, else a random secret per process), truncated
to 32 base64url characters (`src/common/prompt-cache-key.ts`). It is stable for the conversation
and says nothing about it: not the session id, the account or the content. Keys are scoped, so ids
from different stores never collide.

| Caller | Key from | Scope |
| --- | --- | --- |
| Desktop Code sessions and `edgecoder code` (IDE provider sessions) | session id, per role (lead and worker prompts differ) | `session-lead`, `session-worker` |
| Desktop Chat / Code view turns (`/v1/ide/chat`) | the app's chat id | `ide-chat` |
| Helpers (tentacles) | the helper's id (its `sessionId` hint) | `api:<account>` |
| Desktop bits | bot id | `bit` |
| OpenAI / Anthropic-compatible clients (connections, the hosted API) | the client's session: `x-session-id`, OpenAI `user`, `metadata.user_id`, `edgecoder.sessionId` | `api:<account>` |
| Portal chat (network and web) | conversation id | `portal-chat` |
| Cloud bits | bot id | `cloud-bit` |
| Cloud workspace sessions (the portal's agent loop) | account and session key | `cloud-session` |

`backendChat(..., { cacheKey })` puts the key on every call of an agent loop; `networkBackend`
takes `req.cacheKey`, else the target's, else makes one from the client's session id. The IDE
without an enrolled agent (an API key) sends the key to the hosted endpoint as its session id,
and the portal makes its own key from it. With a key, Auto's raw session id is no longer sent to
the coordinator; the key stands in for it.

## Routing (coordinator)

`src/swarm/coordinator/prompt-cache-affinity.ts`, wired in `routes/inference.ts`.

- **Memo.** After a call with a key is served (its last piece, no error), the coordinator
  remembers key → (agent, model) for `PROMPT_CACHE_AFFINITY_TTL_MS` (20 minutes), in memory, at
  most 50,000 keys (oldest first). A restart forgets them: the next call is routed as usual.
- **Named model calls** (`network`, `mine`): when the key has a memo for this model, the agent is
  held for the call (dispatch's soft preference, `PROMPT_CACHE_AFFINITY_HOLD_MS`, 2.5 s, with the
  same pull hold and refusal re-placement as locality) only if, right then:
  - it may take the call (claim rule: model reported, placement, market, context window; for
    "My machines" one of the requester's own),
  - the model is still warm there (loaded, or served within the last 5 minutes),
  - it could claim it now (live, pulling, a free slot by count and by its own report, admission),
  - it is running at most `PROMPT_CACHE_AFFINITY_MAX_ACTIVE` (1) other model calls,
  - the completion check did not leave it out of this call.
  Otherwise the call is routed exactly as before (locality, own-machine proximity), and whoever
  serves it becomes the key's host. The hold replaces locality's nearest-host hold for that call:
  a cached prefix is worth more than distance (seconds of prefill against tens of milliseconds).
- **Model `auto`**: best fit already had session affinity (keep the last turn's machine while
  waiting for it beats re-reading the prompt elsewhere, `best-fit.ts`). The key is now that
  session (`ck:<key>`), instead of a hash of the first turns.
- **Reservations**: the reserved machine runs the call anyway; measured only.

**Fairness.** Nothing is ever queued behind a busy host: the preference is set only when the host
could claim the call at once, it is a hold other agents respect only while that host has room
(`leftForPreferred`), and it lapses after the hold either way. A key cannot pin a host: a busy,
cold, full or failing host is skipped and the key moves. The claim rules, reservations, owner
placement, the model catalog (#54), the completion and start checks and the backpressure bound are
unchanged; affinity only chooses among hosts they already allow.

**Flag.** `PROMPT_CACHE_AFFINITY` is on by default: it only reorders which allowed, idle-enough
host gets the first look at a call, for a couple of seconds, and with `off` the calls are still
measured, so the effect can be compared on the same traffic.

## Admission (completion check)

Before a named network call is queued, the coordinator estimates whether it would finish within its
time limit (90% of `timeoutMs`, 162 s by default) and refuses it `503 no_capacity` (`reason: busy`)
if no class of host would. That estimate counts the prompt it has to read at the class's measured
prefill rate.

A turn of a conversation whose prefix is cached on its last host is judged on the rest of its prompt
there. Each served call leaves on its key's memo the prompt tokens the host reported and a signature
of its tools and messages: a chained hash at every message boundary (the last 256). A later call
with the same key, for the same model, is credited on that host's class while the host still holds
the model, is not blacklisted, and has it warm:

- the longest leading run of messages it shares with that call (tools first: other tools, nothing);
- all of them: the tokens the host reported for that call; fewer (older tool results compacted, a
  note appended to a message): the estimate of the shared messages' tokens, never more;
- none (a key shared by parallel workers, a history rewritten from the start): no credit.

Every completion estimate and refusal logs `promptCache`: `credited` tokens, the shared messages
(`messages` of `of`), and when nothing was credited, why (`no_key`, `no_memo`, `model_changed`,
`no_tokens`, `no_signature`, `diverged`, `host_gone`, `host_cold`, `off`).

The pull-time re-check credits the same prefix to the host that had it at submit. The prefill rate
samples count only the tokens a hit actually read, so a cache hit (~31k tokens in 66 ms) no longer
passes for a fast cold read. Before this, a Code session's 45-75k-token turns on the single
`qwen3-coder:30b` host (4x RX 5700 XT, ~280 tok/s cold) were estimated at ~250 s and refused,
although the host read them from cache in about 2 s.

## Hosts

- **Ollama** keeps the last prompt's KV per parallel slot and reuses the longest common prefix.
  It reloads a model (dropping the cache) when `num_ctx` changes: a network agent serves every
  call with one fixed window (`AGENT_CONTEXT_WINDOW` or its memory estimate), and per-call options
  that change (temperature, `num_predict`) do not affect the cache. `keep_alive` decides how long
  the model, and so the cache, stays (`AGENT_MODEL_KEEP_ALIVE`: 30 minutes on hosts by default, 5 in the desktop app).
- **vLLM**: automatic prefix caching, `--enable-prefix-caching` (the default in the V1 engine; all
  install profiles pass it) plus `--enable-prompt-tokens-details` so replies report the cached
  tokens. The agent reads `enable_prefix_caching` from `/metrics` and warns when it is off.
- **MLX** (`mlx_lm.server`) keeps a prompt cache of its own.
- **llama.cpp server** is not an engine the agent drives today. If one is added: send
  `cache_prompt: true` (the default in current builds) and leave slot choice to the server's
  prompt-similarity slot selection, which already picks the slot holding the longest matching
  prefix; no key needs to reach the host.
- **Cloud hosts**: the provider caches prompts per API key on its side, whatever host relays the call.

The key never reaches a host: hosts only see the same byte-identical prefix again.

**Byte-stable prefixes.** Messages and tools are serialized the same way every call
(`streamSubmitted`, `toOpenAiMessages` numbers tool call ids in order, tool lists come from fixed
tables). The system prompt sits ahead of the whole conversation, so anything in it that changes
between turns makes the host read everything again. What changed per turn, and what it does now
(#834):

- The Code view's workstream briefing ("updated 5 min ago") is kept per session or chat while the
  chat is in use, and written again only after 20 minutes idle (the memo's TTL, so by then no host
  is counted on to hold the conversation).
- The checkout note says only "up to date with origin/main" in that case: no "fetched just now" and
  no count of local commits (the model sees its own commits in the conversation).
- The web note uses one sentence for citations (`cite: "ask"`: cite inline only when the latest
  message asks for sources) instead of switching with each message's wording.
- The coding agent's prompt leaves out queue depth and connected agents.

Within one turn the agent loop already sends the same system prompt on every step.

## Measuring

Each served call with a key is logged (`prompt_cache_call`: hit, repeat, reason, prompt tokens,
prefill ms, cached tokens) and counted:

- `GET /admin/prompt-cache` (admin token): config, keys held, counts since start
  (`submitted`, `served`, `repeat`, `hits`, `preferred`, `preferredHits`, `hitRate`), the reasons a
  call was or was not held for its host, and prefill over the last 2,000 calls split into `hit`
  (ran on the key's previous host), `miss` (a repeat call that ran elsewhere) and `first` (p50/p90
  prefill ms, ms per 1k prompt tokens, prompt and cached tokens).
- `/metrics`: `edgecoder_prompt_cache_calls_total`, `_repeat_calls_total`, `_hits_total`,
  `_preferred_total`.
- `npx tsx scripts/bench/prompt-cache-prefill.ts [model]`: the table above on any local Ollama
  (skips when there is none).

Prefill is Ollama's `prompt_eval_duration`; for vLLM and MLX it is the time to the first piece.

## Pricing

Unchanged. See the PR that added this for a proposal on discounting cached prompt tokens.
