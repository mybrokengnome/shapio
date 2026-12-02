import { createHash } from 'node:crypto';
import type { ContentData } from '../../db/contentData.js';
import { canonicalJson, componentLookupOf } from '../itemIds.js';
import type { ContentModel } from '../model.js';
import { fieldsWithoutItemIds } from '../withoutItemIds.js';

/**
 * Hashes the pull guard compares (plan promotion §5) and the promotion key (§3).
 *
 * Content: item IDs never match across instances (a write stores random ones, a conversion stores IDs derived
 * with the instance's own key), so the hash is over the stored content with every component instance's ID
 * removed, by the schema: only component and zone items lose `__id`, so a `json` field holding a `__id` of its
 * own still counts. Each side hashes with the model the content was stored under.
 */
const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** The model parts the content hash reads: its effective fields and its components. */
export type HashModel = Pick<ContentModel, 'definition' | 'components'>;

/** `sha256:<hex>` of the content without item IDs, in canonical JSON (key order never matters). */
export const promotionContentHash = (data: Readonly<ContentData>, model: HashModel): string =>
  sha256(
    canonicalJson(fieldsWithoutItemIds(model.definition.fields, data, componentLookupOf(model.components))),
  );

/** The hash of published content, or null when nothing is published (the guard's "was not live"). */
export const promotionStateHash = (data: Readonly<ContentData> | null | undefined, model: HashModel) =>
  data === null || data === undefined ? null : promotionContentHash(data, model);

/**
 * An upstream URL as the promotion key and the "is this myself" check compare it: lower-case scheme and host,
 * no default port, no credentials, query or fragment, no trailing slash on the path. Throws on a value that is
 * not a URL (callers check URLs with `parseDestination` first).
 */
export const normalizeUpstreamUrl = (value: string): string => {
  // WHATWG URL parsing already lower-cases the scheme and host and drops a default port.
  const url = new URL(value);
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
};

/**
 * `change_sets.promotion_key` of a set pulled from (upstream URL, upstream workspace key, upstream set): one
 * local set per upstream set, whatever the environment it came through is called.
 */
export const promotionKeyOf = (input: { url: string; siteKey: string; changeSetId: string }): string =>
  sha256(`${normalizeUpstreamUrl(input.url)}\n${input.siteKey}\n${input.changeSetId.toLowerCase()}`);
