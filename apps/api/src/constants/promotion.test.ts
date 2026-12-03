import { describe, expect, it } from 'vitest';
import * as migration from '../db/migrations/20261203120000_environments_and_promotions.js';
import { SYSTEM_ROLES } from '../permissions/seedRoles.js';
import { SITE_ACTIONS } from '../permissions/types.js';
import { WEBHOOK_EVENT_CATALOG } from '../webhooks/catalog.js';
import {
  ACTIVE_PROMOTION_STATUSES,
  CANCELABLE_PROMOTION_STATUSES,
  EXPORT_ACTION,
  PROMOTION_STATUSES,
} from './promotion.js';
import { CHANGE_SET_EVENTS, PUBLISHING_JOBS } from './publishing.js';

/**
 * The migration keeps its own copies of the feature's names (a migration never changes once it ran); these
 * must stay what the app uses.
 */
describe('promotion constants', () => {
  it('match the migration', () => {
    expect([...PROMOTION_STATUSES]).toEqual([...migration.PROMOTION_STATUSES]);
    expect(PUBLISHING_JOBS.changeSetPull).toBe(migration.PULL_JOB_TYPE);
    expect(CHANGE_SET_EVENTS.pulled).toBe(migration.PULLED_EVENT);
    expect(EXPORT_ACTION).toBe(migration.EXPORT_ACTION);
  });

  it('add changes.export as a workspace action that only Owner and Admin hold by default', () => {
    expect(SITE_ACTIONS).toContain(EXPORT_ACTION);
    const holders = SYSTEM_ROLES.filter((role) =>
      (role.globalActions as readonly string[]).includes(EXPORT_ACTION),
    ).map((role) => role.key);
    expect(holders.sort()).toEqual(['admin', 'owner']);
  });

  it('offer the pulled event to webhooks', () => {
    expect(WEBHOOK_EVENT_CATALOG).toContainEqual({ type: 'change_set.pulled', group: 'change_set' });
  });

  it('cancel only pulls that are still running', () => {
    for (const status of CANCELABLE_PROMOTION_STATUSES) {
      expect(ACTIVE_PROMOTION_STATUSES).toContain(status);
    }
  });
});
