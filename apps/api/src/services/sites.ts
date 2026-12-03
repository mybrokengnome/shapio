import { PRIMARY_SITE_ID } from '../constants/sites.js';
import { db } from '../db/index.js';
import type { Database } from '../db/index.js';
import { isUniqueViolation } from '../db/sql/errors.js';
import { AppError } from '../helpers/appError.js';
import { assignedSiteIdsOf } from '../permissions/sites.js';
import type { AdminPrincipal, TokenPrincipal } from '../permissions/types.js';
import * as appUsersRepository from '../repositories/appUsers.js';
import * as contentPurgeRepository from '../repositories/contentPurge.js';
import * as mediaAssetsRepository from '../repositories/mediaAssets.js';
import type { SiteLookup } from '../repositories/requestState.js';
import * as schemaModelsRepository from '../repositories/schemaModels.js';
import * as sitesRepository from '../repositories/sites.js';
import type { SiteRow } from '../repositories/sites.js';
import { lockSchema } from '../schema/planner/locks.js';
import type { ActorContext, SiteRef } from './actorContext.js';
import {
  effectiveOf,
  readInstanceWorkflow,
  toSiteSetting,
  type ApprovalWorkflow,
} from './approvalWorkflows.js';
import { recordAudit } from './audit.js';
import { linkNewWorkspace } from './sharedEntriesFanOut.js';

/**
 * Sites (plan agentic-ecosystem §H, ADR 0011): the tenants of content. The schema, locales, admin users and
 * roles are shared; everything a site publishes is its own. Exactly one site is primary: requests that name
 * no site go to it. The flag can move to another site (`makePrimarySite`); the primary site cannot be deleted.
 */
export type SiteView = {
  id: string;
  key: string;
  name: string;
  isPrimary: boolean;
  /**
   * Ships and schedules approved change sets only: the site has an effective approval workflow (its own, or
   * the instance default it inherits; plan approval-workflows). Read-only here.
   */
  requireApproval: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

export type SiteSummaryView = Pick<SiteView, 'id' | 'key' | 'name' | 'isPrimary'>;

export const toSiteView = (row: SiteRow, instanceWorkflow: ApprovalWorkflow | null): SiteView => ({
  id: row.id,
  key: row.key,
  name: row.name,
  isPrimary: row.is_primary,
  requireApproval: effectiveOf(toSiteSetting(row), instanceWorkflow) !== null,
  version: row.version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const toSiteSummary = (row: SiteRow): SiteSummaryView => ({
  id: row.id,
  key: row.key,
  name: row.name,
  isPrimary: row.is_primary,
});

export const toSiteRef = (row: Pick<SiteRow, 'id' | 'key'>): SiteRef => ({ id: row.id, key: row.key });

const siteNotFound = () => new AppError(404, 'SITE_NOT_FOUND', 'Workspace not found');

/** A site's summary by ID (`me` for a site the admin holds no role on: they see its name, nothing else). */
/** How many sites the instance has, whatever roles the caller holds (one: per-site schema UI is moot). */
export const countSites = (): Promise<number> => sitesRepository.count();

export const getSiteSummary = async (siteId: string): Promise<SiteSummaryView> => {
  const site = await sitesRepository.findById(siteId);
  if (!site) {
    throw siteNotFound();
  }
  return toSiteSummary(site);
};

/** The reference of a site by ID (jobs and deferred work carry the ID of the site they belong to). */
export const getSiteRef = async (siteId: string, executor: Database = db): Promise<SiteRef> => {
  const site = await sitesRepository.findById(siteId, executor);
  if (!site) {
    throw siteNotFound();
  }
  return toSiteRef(site);
};

/** The primary site as it is now (extension services that follow it read it on every call). */
export const getPrimarySite = async (executor: Database = db): Promise<SiteRef> =>
  toSiteRef(await sitesRepository.findPrimary(executor));

/**
 * The built-in site (the one the sites migration created), for work queued before sites existed: a job or
 * outbox event without a site belongs to it, since the migration moved all earlier data there. Undefined once
 * that site has been deleted: such work then has no site and must fail, never go to the current primary.
 */
export const findPreSitesSite = async (executor: Database = db): Promise<SiteRef | undefined> => {
  const site = await sitesRepository.findById(PRIMARY_SITE_ID, executor);
  return site && toSiteRef(site);
};

/**
 * The sites a principal works on: every site for a role assigned on every site (or a network token),
 * otherwise the sites it holds a role on. Used by `me` and the site switcher.
 */
export const listAccessibleSites = async (principal: AdminPrincipal | TokenPrincipal): Promise<SiteRow[]> => {
  if (principal.kind === 'token') {
    return principal.siteId === null ? sitesRepository.list() : sitesRepository.findByIds([principal.siteId]);
  }
  return principal.networkRoleIds.length > 0
    ? sitesRepository.list()
    : sitesRepository.findByIds(assignedSiteIdsOf(principal.assignments));
};

/** The instance's default approval workflow, which `requireApproval` of inheriting sites follows. */
const instanceWorkflow = async (executor: Database = db) => readInstanceWorkflow(executor);

const toSiteViews = async (rows: readonly SiteRow[], executor: Database = db): Promise<SiteView[]> => {
  const instance = await instanceWorkflow(executor);
  return rows.map((row) => toSiteView(row, instance));
};

export const listSites = async (principal: AdminPrincipal | TokenPrincipal): Promise<SiteView[]> =>
  toSiteViews(await listAccessibleSites(principal));

export const getSite = async (principal: AdminPrincipal | TokenPrincipal, id: string): Promise<SiteView> => {
  const site = (await listAccessibleSites(principal)).find((row) => row.id === id);
  if (!site) {
    throw siteNotFound();
  }
  return toSiteView(site, await instanceWorkflow());
};

/** Every site, primary first (`shapio sites list`, which runs on the server host without a principal). */
export const listAllSites = async (database: Database = db): Promise<SiteView[]> =>
  toSiteViews(await sitesRepository.list(database), database);

/** A new site starts empty: its own publication sequence at 0, and no app roles bound (deny by default). */
export const createSite = async (
  context: ActorContext,
  input: { key: string; name: string },
  database: Database = db,
): Promise<SiteView> => {
  try {
    return await database.transaction().execute(async (trx) => {
      const site = await sitesRepository.insert({ key: input.key, name: input.name.trim() }, trx);
      await sitesRepository.insertPublicationState(site.id, trx);
      // Shared entries (plan shared-content, D3): it reads every home's entries from its first snapshot on.
      await linkNewWorkspace(trx, site.id, new Date());
      await recordAudit(trx, {
        ...context,
        action: 'site.create',
        target: { type: 'site', id: site.id },
        metadata: { key: site.key, name: site.name },
      });
      return toSiteView(site, await instanceWorkflow(trx));
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(409, 'SITE_KEY_TAKEN', 'A workspace with this key already exists', undefined, {
        cause: error,
      });
    }
    throw error;
  }
};

/** Optimistic: fails with VERSION_CONFLICT when the site changed since `expectedVersion` was read. */
export const renameSite = async (
  context: ActorContext,
  id: string,
  input: { expectedVersion: number; name: string },
): Promise<SiteView> =>
  db.transaction().execute(async (trx) => {
    const current = await sitesRepository.findById(id, trx);
    if (!current) {
      throw siteNotFound();
    }
    const updated = await sitesRepository.renameIfVersion(id, input.expectedVersion, input.name.trim(), trx);
    if (!updated) {
      throw new AppError(409, 'VERSION_CONFLICT', 'The workspace changed since you loaded it', {
        expectedVersion: input.expectedVersion,
        actualVersion: current.version,
      });
    }
    await recordAudit(trx, {
      ...context,
      action: 'site.update',
      target: { type: 'site', id },
      metadata: { name: { from: current.name, to: updated.name } },
    });
    return toSiteView(updated, await instanceWorkflow(trx));
  });

/**
 * Deletes an empty site: no live entries, media or app users, no folders, change sets or definitions of its
 * own. Its soft-deleted entries (with their history), definitions, media assets and app users are purged first; its tokens, webhooks, deployment
 * connections, role assignments, app role bindings, snapshot ledger and usage counters go with it.
 */
export const deleteSite = async (context: ActorContext, id: string): Promise<void> => {
  await db.transaction().execute(async (trx) => {
    const site = await sitesRepository.lockById(id, trx);
    if (!site) {
      throw siteNotFound();
    }
    if (site.is_primary) {
      throw new AppError(
        409,
        'SITE_IS_PRIMARY',
        'The primary workspace cannot be deleted. Make another workspace primary first.',
      );
    }
    // Serialized with schema changes, so no definition can be created on the site meanwhile.
    await lockSchema(trx);
    const contents = {
      ...(await sitesRepository.countContents(id, trx)),
      // The site's own content types and components (plan site-schema): delete or share them first.
      definitions: await schemaModelsRepository.countSiteDefinitions(id, trx),
      // Shared content types whose entries live here (plan shared-content, D9): clear or move the home first.
      homes: await schemaModelsRepository.countHomedDefinitions(id, trx),
    };
    if (Object.values(contents).some((count) => count > 0)) {
      throw new AppError(
        409,
        'SITE_NOT_EMPTY',
        'Only an empty workspace can be deleted: remove its entries, media, change sets, app users, and content types, and move or clear the home of every content type whose shared entries live here',
        contents,
      );
    }
    await contentPurgeRepository.purgeDeletedEntriesOfSite(id, trx);
    const deletedDefinitions = await schemaModelsRepository.findDeletedIdsOfSite(id, trx);
    await contentPurgeRepository.purgeDeletedEntriesOfModels(deletedDefinitions, trx);
    await schemaModelsRepository.purgeDefinitions(deletedDefinitions, trx);
    // A deleted shared type keeps its home for a restore; the home it named goes with the workspace.
    await schemaModelsRepository.clearHomeOfDeleted(id, new Date(), trx);
    await mediaAssetsRepository.deleteSoftDeletedOfSite(id, trx);
    await appUsersRepository.deleteSoftDeletedOfSite(id, trx);
    await sitesRepository.deleteById(id, trx);
    await recordAudit(trx, {
      ...context,
      action: 'site.delete',
      target: { type: 'site', id },
      metadata: { key: site.key, name: site.name },
    });
  });
};

/** The site `makePrimarySite` moves the flag to: by ID (the admin API) or by key (the CLI). */
export type SiteTarget = Exclude<SiteLookup, { by: 'primary' }>;

const matchesTarget = (row: SiteRow, target: SiteTarget) =>
  target.by === 'id' ? row.id === target.id : row.key === target.key;

/**
 * Makes another site the primary one: requests that name no site, and credentials that belong to no site,
 * go to it from the next request on. Every site row is locked first (in ID order), so concurrent switches
 * and a delete racing a switch see one consistent flag. Already primary: returned unchanged, no audit row.
 * Only `updated_at` changes: `version` guards the name, SEO defaults and approval settings, which this
 * does not touch.
 */
export const makePrimarySite = async (
  context: ActorContext,
  target: SiteTarget,
  database: Database = db,
): Promise<SiteView> =>
  database.transaction().execute(async (trx) => {
    const sites = await sitesRepository.lockAll(trx);
    const site = sites.find((row) => matchesTarget(row, target));
    if (!site) {
      throw siteNotFound();
    }
    if (site.is_primary) {
      return toSiteView(site, await instanceWorkflow(trx));
    }
    const previous = sites.find((row) => row.is_primary);
    if (previous) {
      await sitesRepository.setPrimary(previous.id, false, trx);
    }
    const updated = await sitesRepository.setPrimary(site.id, true, trx);
    await recordAudit(trx, {
      ...context,
      action: 'site.make_primary',
      target: { type: 'site', id: site.id },
      metadata: {
        key: site.key,
        name: site.name,
        previous: previous ? { id: previous.id, key: previous.key, name: previous.name } : null,
      },
    });
    return toSiteView(updated, await instanceWorkflow(trx));
  });

export type SiteResolutionInput = {
  /** The site the credential belongs to (a site token); undefined when the credential names none. */
  credentialSiteId: string | undefined;
  /** The site key the request names (`Shapio-Site` header or `?site=`). */
  requestedKey: string | undefined;
};

/** Reads the site a lookup names; undefined when none matches. */
export type SiteReader = (lookup: SiteLookup) => Promise<SiteRef | undefined>;

/** The site a lookup names, read on its own (a request whose state was read without its site). */
export const findSite: SiteReader = async (lookup) => {
  switch (lookup.by) {
    case 'id':
      return sitesRepository.findById(lookup.id).then((row) => row && toSiteRef(row));
    case 'key':
      return sitesRepository.findByKey(lookup.key).then((row) => row && toSiteRef(row));
    case 'primary':
      return toSiteRef(await sitesRepository.findPrimary());
  }
};

/**
 * Which site a request is about (sites plan §H): the credential's site, else the site the request names,
 * else the primary site. A request that names a different site than its credential is refused
 * (403 `SITE_MISMATCH`), never redirected; an unknown key is 404 `SITE_NOT_FOUND`.
 * `read`: where the site is read; a request passes its once-per-request state read
 * (`repositories/requestState.ts`), which reads the site with the versions in one statement.
 */
export const resolveSite = async (
  { credentialSiteId, requestedKey }: SiteResolutionInput,
  read: SiteReader = findSite,
): Promise<SiteRef> => {
  if (credentialSiteId !== undefined) {
    const site = await read({ by: 'id', id: credentialSiteId });
    if (!site) {
      throw siteNotFound();
    }
    if (requestedKey !== undefined && requestedKey !== site.key) {
      throw new AppError(
        403,
        'SITE_MISMATCH',
        `This credential belongs to workspace "${site.key}", not "${requestedKey}"`,
      );
    }
    return site;
  }
  if (requestedKey !== undefined) {
    const site = await read({ by: 'key', key: requestedKey });
    if (!site) {
      throw new AppError(404, 'SITE_NOT_FOUND', `No workspace has the key "${requestedKey}"`);
    }
    return site;
  }
  const primary = await read({ by: 'primary' });
  if (!primary) {
    // Every instance has exactly one primary site: migrations create it, the flag only ever moves to
    // another site, and the primary site cannot be deleted.
    throw new Error('No primary workspace');
  }
  return primary;
};
