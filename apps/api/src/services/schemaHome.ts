import { isModelDefinition } from '@shapio/schema';
import type { Kysely, Transaction } from 'kysely';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import * as sitesRepository from '../repositories/sites.js';
import { definitionNotFound, homeNotAllowed, schemaVersionConflict } from '../schema/errors.js';
import {
  activateDefinitions,
  type ActivationItem,
  type ActivationResult,
} from '../schema/planner/activate.js';
import { assertHomeChangesAllowed, assertMayChangeHomes } from '../schema/planner/homes.js';
import { buildChangePlan } from '../schema/planner/plan.js';
import type { ActiveDefinition } from '../schema/snapshot.js';
import { recordAudit } from './audit.js';
import { seesEverySite } from './networkScope.js';
import { assertCanChangeNetworkSchema, assertCanManage, type SchemaServiceContext } from './schemaAccess.js';
import { assertWritable, plannerInputOf, type HomeView } from './schemaDefinitions.js';

/**
 * The home workspace of a shared content type's entries (plan shared-content, D1). Setting, moving, or
 * clearing it is metadata, like a scope change (services/schemaScope.ts): a new revision of the same
 * definition for every member of the family, the global schema version bumped, no snapshot taken (the
 * fan-out numbers the reading workspaces afterwards). The caller must read and publish the type in the new
 * home (or, clearing, the current one), and entries never move, so a home can only be set or moved while no
 * other workspace holds a live entry of the family, and only cleared while no entry of another workspace
 * links to its entries (schema/planner/homes.ts); all checked again under the activation's exclusive locks.
 */
export type HomeChangeInput = {
  id: string;
  /** The workspace to make the home; null clears it. */
  homeSiteId: string | null;
  /** The definition's active version the caller saw. */
  expectedVersion: number;
};

export type HomeChangeOutcome = {
  status: 'activated' | 'unchanged';
  definitionId: string;
  home: HomeView | null;
  version: number;
  schemaVersion: number;
};

type Executor = Kysely<DB> | Transaction<DB>;

/** The definition, if it can have a home: a shared collection or singleton at the root of its family. */
const homeableOf = (context: SchemaServiceContext, id: string): ActiveDefinition => {
  // The request's view: another workspace's definition reads as not found.
  const active = context.snapshot.byId.get(id);
  if (!active) {
    throw definitionNotFound(id);
  }
  if (!isModelDefinition(active.definition)) {
    throw homeNotAllowed('Components and interfaces hold no entries, so they cannot have a home workspace.');
  }
  if (active.definition.extends !== undefined) {
    const [rootId] = context.snapshot.network.ancestors(id);
    const root = rootId === undefined ? undefined : context.snapshot.network.byId.get(rootId);
    throw homeNotAllowed(
      `"${active.definition.apiKey}" extends "${root?.definition.apiKey ?? rootId ?? ''}" and its entries live where that type's do. Set the home workspace of "${root?.definition.apiKey ?? rootId ?? ''}" instead.`,
    );
  }
  if (active.siteId !== null) {
    throw homeNotAllowed(
      'Only a content type shared with all workspaces can have a home workspace. Share it with all workspaces first.',
    );
  }
  return active;
};

const findHomeSite = async (executor: Executor, siteId: string) => {
  const site = await sitesRepository.findById(siteId, executor);
  if (!site) {
    throw new AppError(404, 'SITE_NOT_FOUND', 'No such workspace');
  }
  return site;
};

export const changeHome = async (
  context: SchemaServiceContext,
  input: HomeChangeInput,
): Promise<HomeChangeOutcome> => {
  // It changes what every workspace reads: network schema permission, plus the definition's own.
  await assertCanChangeNetworkSchema(context);
  await assertCanManage(context, input.id);
  await assertWritable(context);
  const active = homeableOf(context, input.id);
  if (active.version !== input.expectedVersion) {
    throw schemaVersionConflict(input.expectedVersion, active.version);
  }
  const from = active.homeSiteId ?? null;
  const to = input.homeSiteId;
  const target = to === null ? null : await findHomeSite(context.db, to);
  const home = target ? { siteId: target.id, key: target.key, name: target.name } : null;
  if (to === from) {
    return {
      status: 'unchanged',
      definitionId: input.id,
      home,
      version: active.version,
      schemaVersion: context.snapshot.version,
    };
  }
  // A family moves together, from its root (the definition, checked above): every kind with it.
  const network = context.snapshot.network;
  const familyIds = [input.id, ...network.family(input.id).filter((id) => id !== input.id)];
  const { active: all, siteKeys } = await plannerInputOf(context);
  // Checked again under the activation's locks; here first, so nothing is planned for a refused change.
  const changes = familyIds.map((modelId) => ({ modelId, from, to }));
  await assertMayChangeHomes(context.actor, context.permissions, changes);
  await assertHomeChangesAllowed(context.db, changes, { siteKeys, detailed: seesEverySite(context.actor) });
  const items: ActivationItem[] = familyIds.flatMap((id) => {
    const member = network.byId.get(id);
    if (!member) {
      return [];
    }
    return [
      {
        plan: buildChangePlan({
          before: member.definition,
          after: member.definition,
          fromVersion: member.version,
          active: all,
          siteId: null,
          hasContent: true,
          siteKeys,
        }),
        after: member.definition,
        expectedVersion: member.version,
        // Stored on the root only; the kinds take a new revision with it, so their editors reload too.
        ...(id === input.id ? { moveHome: { homeSiteId: to } } : {}),
      },
    ];
  });
  const [first, ...others] = items;
  // The workspace may have been deleted meanwhile (a workspace delete takes the schema lock too).
  const recheck = async (trx: Transaction<DB>) => {
    if (to !== null) {
      await findHomeSite(trx, to);
    }
    return undefined;
  };
  const results = await activateDefinitions(context.db, {
    items: [{ ...(first as ActivationItem), recheck }, ...others],
    actor: context.actor,
    permissions: context.permissions,
    ...(context.requestId ? { requestId: context.requestId } : {}),
    ...(context.ip ? { ip: context.ip } : {}),
    afterFlip: async (trx, flipped) => {
      await recordAudit(trx, {
        actor: context.actor,
        action: 'schema.home',
        target: { type: 'model', id: input.id },
        metadata: {
          apiKey: active.definition.apiKey,
          from: from === null ? null : { siteId: from },
          to: to === null ? null : { siteId: to },
          schemaVersion: flipped.schemaVersion,
          family: familyIds,
        },
        ...(context.requestId ? { requestId: context.requestId } : {}),
        ...(context.ip ? { ip: context.ip } : {}),
      });
    },
  });
  const result = results.find((entry) => entry.definitionId === input.id) as ActivationResult;
  return {
    status: 'activated',
    definitionId: input.id,
    home,
    version: result.version ?? active.version,
    schemaVersion: result.schemaVersion,
  };
};
