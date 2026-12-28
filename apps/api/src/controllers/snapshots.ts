import type { FastifyRequest } from 'fastify';
import type { SnapshotChangesQuery } from '../routes/snapshots/schemas.js';
import { loadSchemaLens, namesSchemaVersion, type ContentServiceContext } from '../services/contentAccess.js';
import * as snapshotChangesService from '../services/snapshotChanges.js';
import { usagePrincipalKey } from '../usage/keys.js';
import { contextDeferringVersion } from './delivery.js';

/**
 * The context of a snapshot request: a schema version it names is read only once the caller may read the
 * workspace's snapshots (the check every snapshot route makes, without a version), so a caller that may not gets
 * exactly the answer it gets without one.
 */
const snapshotContextOf = async (request: FastifyRequest): Promise<ContentServiceContext> => {
  const { context, versionError } = await contextDeferringVersion(request);
  if (!versionError && !namesSchemaVersion(context)) {
    return context;
  }
  // The snapshot routes' own check (401 for an anonymous caller that may read nothing), without a version.
  await snapshotChangesService.currentSnapshot(context);
  if (versionError) {
    throw versionError;
  }
  return loadSchemaLens(context);
};

/**
 * Counts a successful snapshot request served at a named or pinned schema version: a client syncing changes
 * at an older version depends on it. Snapshot requests count towards nothing else.
 */
const recordSchemaVersion = (request: FastifyRequest, context: ContentServiceContext) => {
  const principalKey = usagePrincipalKey(context.actor);
  if (principalKey !== null && context.lens) {
    request.server.usage.recordSchemaVersionRead(context.site.id, principalKey, context.lens.requested);
  }
};

export const listSnapshotChanges = async (request: FastifyRequest<{ Querystring: SnapshotChangesQuery }>) => {
  const context = await snapshotContextOf(request);
  const changes = await snapshotChangesService.listSnapshotChanges(context, request.query);
  recordSchemaVersion(request, context);
  return changes;
};

export const getCurrentSnapshot = async (request: FastifyRequest) => {
  const context = await snapshotContextOf(request);
  const current = await snapshotChangesService.currentSnapshot(context);
  recordSchemaVersion(request, context);
  return current;
};
