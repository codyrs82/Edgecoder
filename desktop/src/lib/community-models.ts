// "Allow community models" (site-docs/guide/community-models.md): one setting on the account, read from and
// written to the portal (GET/PUT /me/community-models), so the web, every Mac and the iPhone agree.
// The pickers tag community models and ask before one is used while it is off; the coordinator
// refuses one for an account that has it off, whatever the app does.
import { writable, get } from "svelte/store";
import { getCommunityModelsSetting, putCommunityModelsSetting } from "./api";
import { isCuratedModel } from "./model-curation";

/** The account's setting as last read (false until read: the default, and the safe side). */
export const allowCommunityModels = writable(false);

let loaded: Promise<boolean> | null = null;

/** Read the setting from the portal (once; `force` reads it again). Signed out or unreachable: unchanged. */
export function loadCommunitySetting(force = false): Promise<boolean> {
  if (!loaded || force) {
    loaded = Promise.resolve()
      .then(() => getCommunityModelsSetting())
      .then((r) => {
        allowCommunityModels.set(r.allowCommunityModels === true);
        return r.allowCommunityModels === true;
      })
      .catch(() => {
        loaded = null;
        return get(allowCommunityModels);
      });
  }
  return loaded;
}

/** Turn the setting on or off on the account. Throws when the portal refuses (the caller says so). */
export async function setCommunitySetting(allow: boolean): Promise<boolean> {
  const r = await putCommunityModelsSetting(allow);
  allowCommunityModels.set(r.allowCommunityModels === true);
  loaded = Promise.resolve(r.allowCommunityModels === true);
  return r.allowCommunityModels === true;
}

/** A network row is a community model: the coordinator says so (curated: false), else judged by its name. */
export function isCommunityRow(m: { model: string; curated?: boolean; cloudRank?: number }): boolean {
  if (typeof m.curated === "boolean") return !m.curated;
  if (typeof m.cloudRank === "number") return false;
  return !isCuratedModel(m.model);
}
