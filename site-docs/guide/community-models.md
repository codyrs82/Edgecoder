---
title: Curated and Community Models
description: Which network models EdgeCoder lists as curated, which are community models a host added, and the "Allow community models" setting.
---

# Curated and Community Models

Hosts can serve any model they like. EdgeCoder lists every model on the network, but splits them in two:

- **Curated**: official model families under their official names, and EdgeCoder's cloud models.
- **Community**: anything else a host added. EdgeCoder hasn't reviewed it. Pickers show a small **Community** tag on these.

## Using a community model

Community models are off by default. Turn them on in **Settings → General → Models → Allow community models**
(desktop app, web, or iPhone). It is one setting on your account, so every device follows it.

With the setting off, picking a community model asks first:

> This model was added by a host and isn't reviewed by EdgeCoder.

**Allow community models** turns the setting on and selects the model. **Cancel** keeps your current choice.

The coordinator checks the setting too: a request that names a community model from an account with the
setting off is refused with `403 community_model_not_allowed`, from any app or API client, including bits
and Code sessions. Models on **your own machines** (`mine/<model>`) are not checked: you installed them.

**Auto never picks a community model**, whatever the setting. To use one, pick it by name.

## What counts as curated

A model is curated when:

1. its name has no `owner/` namespace (a namespaced Ollama upload such as `someone/qwen3-coder-uncensored`, or a
   Hugging Face repo such as `hf.co/org/model`, is always community);
2. its base name, the part before `:`, is an official name from one of these families:
   Qwen, DeepSeek, GLM, Llama, Gemma, Mistral (Mistral, Mixtral, Codestral, Devstral, Magistral), gpt-oss,
   Muse Glimmer, Phi, Kimi, Granite and StarCoder; and
3. its tag is made of ordinary parts: sizes (`8b`, `e4b`, `a3b`), quantizations (`q4_K_M`, `fp16`),
   variants (`instruct`, `thinking`, `coder`), dates (`2507`) or `latest`. A tag such as
   `8b-abliterated` makes the model community.

Every model in the coordinator's cloud catalog is curated too.

The list lives in `src/common/model-curation.ts` (`CURATED_MODEL_NAMES` for families, `TAG_WORDS` and
`TAG_PATTERNS` for tags). To add a family, add its official names there; the desktop app keeps an
identical copy in `desktop/src/lib/model-curation.ts`.

## For developers

- `GET /inference/models` (coordinator) and `GET /portal/api/models` (portal, `swarm`) mark each model
  `curated: true | false`. The portal's `/portal/api/compute/options` marks community rows `community: true`.
- The setting: `GET /me/community-models` → `{ allowCommunityModels, updatedAtMs }`; `PUT /me/community-models`
  with `{ "allowCommunityModels": true | false }`.
- Coordinators read the setting from the portal (`GET /internal/community-models/:accountId`, service token).
  An "allowed" answer is kept a minute and a "not allowed" answer a few seconds, so turning the setting on
  works on the next request and turning it off takes effect within a minute. If the portal can't be reached,
  the request is refused.
- A coordinator operator can lift the refusal and the Auto rule with `COMMUNITY_MODELS_ENFORCE=false`
  ([environment variables](/reference/environment-variables)); models are still marked `curated`.
