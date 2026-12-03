import { CHANGE_SET_EVENTS } from '../constants/publishing.js';
import { SHARED_ENTRIES_CHANGED_EVENT } from '../constants/sharedEntries.js';
import type { OutboxSubscriber } from '../jobs/types.js';
import * as deploymentConnectionsRepository from '../repositories/deploymentConnections.js';
import { ensureQueuedRun } from './runs.js';
import type { TriggerPolicy } from './types.js';

/** Which outbox events start a run, by trigger policy. Unpublishing and deleting live content change the site too. */
export const policyFor = (event: { type: string; payload: unknown }): TriggerPolicy | undefined => {
  switch (event.type) {
    // `shared_entries.changed`: a home's shared entries changed, and this workspace took a number that reads
    // them (plan shared-content, D4).
    case 'entry.published':
    case 'entry.unpublished':
    case SHARED_ENTRIES_CHANGED_EVENT:
      return 'publish';
    case 'entry.deleted':
      return (event.payload as { wasPublished?: boolean } | null)?.wasPublished ? 'publish' : undefined;
    // A kind change moves live content to another route only when the entry had a published head.
    case 'entry.kind_changed':
      return (event.payload as { published?: boolean } | null)?.published ? 'publish' : undefined;
    case CHANGE_SET_EVENTS.shipped:
      return 'change_set';
    case 'schema.activated':
    case 'schema.deleted':
      return 'schema';
    default:
      return undefined;
  }
};

/**
 * Deployment triggers from the outbox (ADR 0007): in the relay's transaction, every enabled connection whose
 * trigger policy matches gets a queued run (or joins the one already queued), so builds follow publishes
 * at least once and bursts coalesce. Deployments are per site (sites plan §H): a site's event builds that
 * site's connections; a network event (a schema change, which every site shares) builds every site's.
 */
export const deploymentOutboxSubscriber: OutboxSubscriber = async (event, trx) => {
  const policy = policyFor(event);
  if (!policy) {
    return;
  }
  for (const connection of await deploymentConnectionsRepository.listTriggeredBy(
    policy,
    event.site_id,
    trx,
  )) {
    await ensureQueuedRun(trx, {
      connectionId: connection.id,
      debounceSeconds: connection.debounce_seconds,
      trigger: policy,
      now: new Date(),
    });
  }
};
