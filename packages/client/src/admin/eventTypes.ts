import type { PublicationAction } from './publishingTypes.js';

/**
 * The `data` of some webhook events (`WebhookEventBody.data`), as the server's services write them to the
 * outbox. Narrow on `WebhookEventBody.type` before reading one.
 */

/** `change_set.shipped`: the set went live as one snapshot. */
export type ChangeSetShippedEventData = {
  changeSetId: string;
  title: string;
  snapshot: number;
  schemaVersion: number | null;
  schemaItems: number;
  items: Array<{ entryId: string; locale: string; action: PublicationAction }>;
  /**
   * Pulled items that published while the entry's draft here stayed as it was (it held unpublished edits).
   * Missing on events from servers before 0.10.0.
   */
  draftKept?: Array<{ entryId: string; locale: string }>;
};

/** `change_set.pulled`: a change set pulled from an environment arrived here, open. */
export type ChangeSetPulledEventData = {
  changeSetId: string;
  title: string;
  promotionId: string;
  environmentName: string;
  /** The set's ID on the upstream instance. */
  upstreamChangeSetId: string;
};

/**
 * `shared_entries.changed`: a home workspace's shared entries changed, and this workspace took a snapshot
 * number (`snapshot`) that reads them at the home's number `homeSnapshot`.
 */
export type SharedEntriesChangedEventData = {
  home: { id: string; key: string };
  homeSnapshot: number;
  snapshot: number;
  /** The shared types whose entries changed, by API ID and delivery route key. */
  models: Array<{ modelKey: string; routeKey: string }>;
};
