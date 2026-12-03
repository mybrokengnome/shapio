import { createHash, createHmac } from 'node:crypto';
import type { ContentData } from '../../db/contentData.js';
import { canonicalJson, componentLookupOf } from '../itemIds.js';
import type { ContentModel } from '../model.js';
import { fieldsWithoutItemIds } from '../withoutItemIds.js';
import { dropUnknownKeys } from './items.js';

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

/**
 * `sha256:<hex>` of the content without item IDs, in canonical JSON (key order never matters), cut to the keys
 * the model has at every component level, as a ship cuts pulled data (`dropUnknownKeys`): a value of a removed
 * field stays on the upstream's revisions but never reaches this instance's, so it must not make the two
 * sides differ (correctness review, second pass, 1).
 */
export const promotionContentHash = (data: Readonly<ContentData>, model: HashModel): string =>
  sha256(
    canonicalJson(
      fieldsWithoutItemIds(
        model.definition.fields,
        dropUnknownKeys(model, data),
        componentLookupOf(model.components),
      ),
    ),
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

/**
 * What a client is told of the state a pull found here, and sends back to choose an overwrite (security review
 * M2): `pin:<hex>`, an HMAC of the hash (or of "nothing") keyed from this instance's signing secret and bound to
 * the workspace and the entry locale or definition. It changes exactly when the state does, so it pins an
 * overwrite to the state the dry run saw, but without the secret it cannot be checked against guessed content,
 * so it tells a reader nothing about fields they may not read. The server compares pins; the stored item keeps
 * the plain hash the ship checks.
 */
export type PinScope =
  | { siteId: string; kind: 'entry'; id: string; locale: string }
  | { siteId: string; kind: 'definition'; id: string };

/** The pin key: derived from the signing secret, for this use only. */
export const promotionPinKey = (signingSecret: string): Buffer =>
  createHmac('sha256', signingSecret).update('shapio:promotion-pin:v1').digest();

export const promotionPin = (key: Buffer, scope: PinScope, hash: string | null): string => {
  const subject =
    scope.kind === 'entry'
      ? `${scope.siteId}\nentry\n${scope.id}\n${scope.locale}`
      : `${scope.siteId}\ndefinition\n${scope.id}`;
  return `pin:${createHmac('sha256', key)
    .update(`${subject}\n${hash ?? 'none'}`)
    .digest('hex')}`;
};
