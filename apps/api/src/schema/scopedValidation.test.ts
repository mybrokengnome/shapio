import type { SchemaDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import { homeIssues, scopedDefinitionsOf, type ScopedDefinition } from './scopedValidation.js';

const HOME = '00000000-0000-4000-8000-0000000000a1';
const SITE = '00000000-0000-4000-8000-0000000000b1';

const definition = (id: string, kind: SchemaDefinition['kind'], extra: Record<string, unknown> = {}) =>
  ({
    id,
    kind,
    apiKey: `d${id.slice(-2)}`,
    label: 'Definition',
    fields: [],
    ...extra,
  }) as unknown as SchemaDefinition;

const codesOf = (proposed: ScopedDefinition[]) => homeIssues(proposed).map((issue) => issue.code);

/** The home rules (plan shared-content, D1). */
describe('homeIssues', () => {
  it('accepts a shared collection or singleton at the root of its family, and anything without a home', () => {
    expect(
      codesOf([
        {
          definition: definition('00000000-0000-4000-8000-000000000001', 'collection'),
          siteId: null,
          homeSiteId: HOME,
        },
        {
          definition: definition('00000000-0000-4000-8000-000000000002', 'singleton'),
          siteId: null,
          homeSiteId: HOME,
        },
        { definition: definition('00000000-0000-4000-8000-000000000003', 'component'), siteId: SITE },
        {
          definition: definition('00000000-0000-4000-8000-000000000004', 'collection'),
          siteId: SITE,
          homeSiteId: null,
        },
      ]),
    ).toEqual([]);
  });

  it('refuses a home on a workspace definition (HOME_REQUIRES_SHARED)', () => {
    const [found] = homeIssues([
      {
        definition: definition('00000000-0000-4000-8000-000000000011', 'collection'),
        siteId: SITE,
        homeSiteId: HOME,
      },
    ]);
    expect(found).toMatchObject({
      code: 'HOME_REQUIRES_SHARED',
      definitionId: '00000000-0000-4000-8000-000000000011',
    });
  });

  it('refuses a home on a component, an interface, or a kind (HOME_NOT_ALLOWED)', () => {
    expect(
      codesOf([
        {
          definition: definition('00000000-0000-4000-8000-000000000021', 'component'),
          siteId: null,
          homeSiteId: HOME,
        },
        {
          definition: definition('00000000-0000-4000-8000-000000000022', 'interface'),
          siteId: null,
          homeSiteId: HOME,
        },
        {
          definition: definition('00000000-0000-4000-8000-000000000023', 'collection', {
            extends: '00000000-0000-4000-8000-000000000001',
          }),
          siteId: null,
          homeSiteId: HOME,
        },
      ]),
    ).toEqual(['HOME_NOT_ALLOWED', 'HOME_NOT_ALLOWED', 'HOME_NOT_ALLOWED']);
  });

  it('carries the home through scopedDefinitionsOf', () => {
    const shared = definition('00000000-0000-4000-8000-000000000031', 'collection');
    expect(scopedDefinitionsOf([{ definition: shared, siteId: null, homeSiteId: HOME }])).toEqual([
      { definition: shared, siteId: null, homeSiteId: HOME },
    ]);
    expect(scopedDefinitionsOf([{ definition: shared, siteId: null }])).toEqual([
      { definition: shared, siteId: null, homeSiteId: null },
    ]);
  });
});
