import { setTimeout as delay } from 'node:timers/promises';
import {
  ACTIVE_PROMOTION_STATUSES,
  selectOverwrites,
  type ChangeSet,
  type OverwritePick,
  type Promotion,
  type PromotionOverwrite,
  type PromotionPlan,
  type ShapioClient,
} from '@shapio/client';
import { UsageError } from '../helpers/usageError.js';
import type { CliIo } from '../types.js';

/** How often a running pull or ship is read again. */
export const POLL_INTERVAL_MS = 500;

const ACTIVE: ReadonlySet<string> = new Set(ACTIVE_PROMOTION_STATUSES);

/** Thrown when a pull or a ship is still running at the wait timeout; it keeps running on the instance. */
export class WaitTimeout extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaitTimeout';
  }
}

const pickName = (pick: OverwritePick) => {
  if ('definition' in pick) {
    return `--use-upstream ${pick.definition}`;
  }
  return `--overwrite ${pick.locale === undefined ? pick.entryId : `${pick.entryId}/${pick.locale}`}`;
};

const missingReason = (pick: OverwritePick) => {
  if ('definition' in pick) {
    return 'the change set holds no such content type';
  }
  return `the change set holds no such entry${pick.locale === undefined ? '' : ' locale'}`;
};

const unchangedReason = (pick: OverwritePick) =>
  'definition' in pick
    ? "nothing to choose (only a content type this set's entries need that differs here can be)"
    : 'nothing to overwrite (only an entry changed here since the upstream, or missing here, can be)';

/**
 * The overwrites the command line asks for, with the plan's pins of this workspace's state:
 * `--overwrite <entry ID>/<locale>` (or `<entry ID>` for each of its locales; an entry is named by its ID here or
 * upstream) and `--use-upstream <content type API ID or ID>`. Naming something the plan does not hold, or
 * something that does not differ here, is a usage error.
 */
export const overwritesFor = (
  plan: PromotionPlan,
  entryRefs: readonly string[],
  definitionRefs: readonly string[] = [],
): PromotionOverwrite[] => {
  const picks = [
    ...entryRefs.map((ref): OverwritePick => {
      const slash = ref.indexOf('/');
      return slash === -1 ? { entryId: ref } : { entryId: ref.slice(0, slash), locale: ref.slice(slash + 1) };
    }),
    ...definitionRefs.map((definition): OverwritePick => ({ definition })),
  ];
  const { overwrite, missing, unchanged } = selectOverwrites(plan, picks);
  const [notFound] = missing;
  if (notFound) {
    throw new UsageError(`${pickName(notFound)}: ${missingReason(notFound)}`);
  }
  const [same] = unchanged;
  if (same) {
    throw new UsageError(`${pickName(same)}: ${unchangedReason(same)}`);
  }
  return overwrite;
};

/** Follows a pull until it ends (done, refused, failed, or canceled), printing each new state. */
export const waitForPull = async (
  client: ShapioClient,
  started: Promotion,
  timeoutMs: number,
  io: CliIo,
): Promise<Promotion> => {
  const deadline = Date.now() + timeoutMs;
  let promotion = started;
  let shown = '';
  for (;;) {
    if (promotion.status !== shown) {
      io.stdout(`  ${promotion.status}\n`);
      shown = promotion.status;
    }
    if (!ACTIVE.has(promotion.status)) {
      return promotion;
    }
    if (Date.now() > deadline) {
      throw new WaitTimeout(
        `The pull ${promotion.id} is still ${promotion.status} after the wait timeout; it keeps running. ` +
          'Follow it in the admin under the environment.',
      );
    }
    await delay(POLL_INTERVAL_MS);
    promotion = await client.admin.promotions.get(promotion.id);
  }
};

export type ShipOptions = { allowBreaking: boolean; allowDestructive: boolean; timeoutMs: number };

/** Ships the arrived set (the workspace's approval workflow and acknowledgements apply) and waits for the end. */
export const shipArrived = async (
  client: ShapioClient,
  changeSetId: string,
  options: ShipOptions,
): Promise<ChangeSet> => {
  const set = await client.admin.changeSets.get(changeSetId);
  let shipped = await client.admin.changeSets.ship(changeSetId, {
    expectedVersion: set.version,
    ...(options.allowBreaking ? { acknowledgeBreaking: true } : {}),
    ...(options.allowDestructive ? { acknowledgeDestructive: true } : {}),
  });
  const deadline = Date.now() + options.timeoutMs;
  while (shipped.status === 'shipping') {
    if (Date.now() > deadline) {
      throw new WaitTimeout(
        `The change set ${changeSetId} is still shipping after the wait timeout; it keeps going.`,
      );
    }
    await delay(POLL_INTERVAL_MS);
    shipped = await client.admin.changeSets.get(changeSetId);
  }
  return shipped;
};
