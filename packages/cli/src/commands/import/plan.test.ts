import { describe, expect, it } from 'vitest';
import { formatPlan, type ImportDiff } from './plan.js';

const empty: ImportDiff = {
  locales: { added: [], changed: [], unchanged: [], defaultLocale: null },
  schema: { added: [], unchanged: [], conflicts: [] },
  appRoles: { added: [], updated: [], unchanged: [] },
  deliveryRoles: { added: [], updated: [], unchanged: [], conflicts: [] },
  appUsers: { added: 0, unchanged: 0, conflicts: [], conflictCount: 0 },
  webhooks: { added: [], unchanged: [] },
  deploymentConnections: { added: [], unchanged: [], needSecrets: [] },
  media: {
    folders: { added: 0, unchanged: 0 },
    added: 0,
    unchanged: 0,
    conflicts: [],
    conflictCount: 0,
    files: [],
  },
  entries: { added: 0, updated: 0, unchanged: 0, conflicts: [], conflictCount: 0, byModel: {} },
  prune: null,
  conflicts: 0,
};

describe('formatPlan', () => {
  it('says in plain words that shared entries are imported into their home workspace', () => {
    const text = formatPlan({
      ...empty,
      entries: {
        ...empty.entries,
        conflicts: [
          {
            id: 'e1',
            model: 'author',
            reason: 'sharedEntryHome',
            detail: 'Shared entries are edited in their home workspace',
          },
          {
            id: 'e2',
            model: 'post',
            reason: 'otherWorkspace',
            detail: 'this ID is in use in another workspace',
          },
        ],
        conflictCount: 2,
      },
      conflicts: 2,
    });
    expect(text).toContain(
      '  ! entry e1 (author): Shared entries are edited in their home workspace (import them there; this workspace links to them)',
    );
    expect(text).toContain('  ! entry e2 (post): otherWorkspace: this ID is in use in another workspace');
  });
});
