import { Kysely, MysqlDialect, PostgresDialect, SqliteDialect, type RawBuilder } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_MODEL_ID as MODEL,
  FIXTURE_SITE_ID as SITE,
  parseFixtureQuery,
} from '../../../test/helpers/compilerFixture.js';
import type { Principal } from '../../permissions/types.js';
import {
  compileFilter,
  compileHeadPage,
  compileHeadQuery,
  memberReadOf,
  NO_LINKED_SEQ,
  type HeadQueryPlan,
  type MemberReads,
} from './compile.js';
import { mysqlContentDialect } from './dialect/mysql.js';
import { postgresContentDialect } from './dialect/postgres.js';
import { sqliteContentDialect } from './dialect/sqlite.js';
import type { ContentSqlDialect } from './dialect/types.js';
import type { FilterNode, ShownTargets } from './types.js';

/**
 * Shared entries (plan shared-content, D2 and D3): a read mixing a homed member (read from its home) and the
 * reader's own member. Each arm takes its own workspace and source; a pinned read takes one snapshot arm per
 * (workspace, number); `$null` on a relation takes one target query per group. Without homes the statement is
 * exactly the one-workspace statement.
 */
const HOMED = '0b5d6f3e-2d55-4f6c-9b1a-5d2c8e9f1a03';
const HOME = 'c3c3c3c3-cccc-4ccc-8ccc-c3c3c3c3c3c3';
const actor = {
  kind: 'appUser',
  appUserId: '7e7e7e7e-7777-4777-8777-777777777777',
  siteId: SITE,
  roleIds: [],
} as Principal;

const DIALECTS: Array<[string, ContentSqlDialect, Kysely<Record<string, never>>]> = [
  ['PostgreSQL', postgresContentDialect, new Kysely({ dialect: new PostgresDialect({ pool: {} as never }) })],
  ['SQLite', sqliteContentDialect, new Kysely({ dialect: new SqliteDialect({ database: {} as never }) })],
  ['MySQL', mysqlContentDialect, new Kysely({ dialect: new MysqlDialect({ pool: {} as never }) })],
];

const LIVE_HOMES: MemberReads = new Map([
  [HOMED, { siteId: HOME, source: { kind: 'heads', state: 'published' } }],
]);
const PINNED_HOMES: MemberReads = new Map([[HOMED, { siteId: HOME, source: { kind: 'snapshot', seq: 7 } }]]);

const plan = (overrides: Partial<HeadQueryPlan> = {}): HeadQueryPlan => ({
  siteId: SITE,
  members: [{ modelId: MODEL }, { modelId: HOMED }],
  source: { kind: 'heads', state: 'draft' },
  locales: { kind: 'any' },
  conditions: [],
  orderBy: [],
  limit: 10,
  ...overrides,
});

const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('memberReadOf', () => {
  it("reads a model under its override, else the read's own workspace and source", () => {
    const base = { siteId: SITE, source: { kind: 'heads', state: 'draft' } } as const;
    expect(memberReadOf(base, LIVE_HOMES, HOMED)).toEqual({
      siteId: HOME,
      source: { kind: 'heads', state: 'published' },
    });
    expect(memberReadOf(base, LIVE_HOMES, MODEL)).toBe(base);
    expect(memberReadOf(base, undefined, HOMED)).toBe(base);
  });

  it('refuses mixing a live read with a pinned one', () => {
    const base = { siteId: SITE, source: { kind: 'heads', state: 'published' } } as const;
    expect(() => memberReadOf(base, PINNED_HOMES, HOMED)).toThrow();
  });
});

describe.each(DIALECTS)('reads with homes on %s', (_name, dialect, compiler) => {
  const compile = (node: RawBuilder<unknown>) => {
    const { sql, parameters } = node.compile(compiler);
    return { sql, parameters: [...parameters] };
  };

  it('compiles exactly as before when nothing is homed', () => {
    const without = compile(compileHeadQuery(plan(), dialect).rows);
    expect(compile(compileHeadQuery(plan({ homes: new Map() }), dialect).rows)).toEqual(without);
    const pinned = plan({ source: { kind: 'snapshot', seq: 3 } });
    expect(compile(compileHeadQuery({ ...pinned, homes: new Map() }, dialect).rows)).toEqual(
      compile(compileHeadQuery(pinned, dialect).rows),
    );
  });

  it("reads the homed arm from the home's published heads and the own arm from the reader's drafts", () => {
    const { sql, parameters } = compile(compileHeadQuery(plan({ homes: LIVE_HOMES }), dialect).rows);
    expect(occurrences(sql, 'union all')).toBe(1);
    expect(parameters).toContain(HOME);
    expect(parameters).toContain(SITE);
    expect(parameters).toContain('published');
    expect(parameters).toContain('draft');
    // Each workspace's condition sits in its own arm, with its own state.
    const [own, homed] = sql.split('union all');
    expect(own).toContain(`'${MODEL}'`);
    expect(homed).toContain(`'${HOMED}'`);
    const ownParams = compile(
      compileHeadQuery(plan({ members: [{ modelId: MODEL }], homes: LIVE_HOMES }), dialect).rows,
    );
    expect(ownParams.parameters).not.toContain(HOME);
  });

  it('a read of the homed model alone reads only the home', () => {
    const { parameters } = compile(
      compileHeadQuery(plan({ members: [{ modelId: HOMED }], homes: LIVE_HOMES }), dialect).rows,
    );
    expect(parameters).toContain(HOME);
    expect(parameters).toContain('published');
    expect(parameters).not.toContain('draft');
  });

  it("a pinned read takes one snapshot arm per workspace and number, and the page's sequence stays the reader's", () => {
    const pinned = plan({ source: { kind: 'snapshot', seq: 3 }, homes: PINNED_HOMES });
    const { sql, parameters } = compile(compileHeadPage(pinned, { total: true }, dialect).rows);
    // The CTE unions two arms; the members' union adds one more.
    expect(occurrences(sql, 'union all')).toBe(2);
    expect(occurrences(sql, 'from publication_log pl')).toBe(2);
    expect(parameters).toContain(HOME);
    expect(parameters).toContain(7);
    expect(parameters).toContain(3);
    // `page_seq` is the reader's sequence.
    expect(sql).toMatch(/ps\.site_id = /);
  });

  it('an unlinked home reads nothing at a pinned number', () => {
    const unlinked: MemberReads = new Map([
      [HOMED, { siteId: HOME, source: { kind: 'snapshot', seq: NO_LINKED_SEQ } }],
    ]);
    const { parameters } = compile(
      compileHeadQuery(
        plan({ members: [{ modelId: HOMED }], source: { kind: 'snapshot', seq: 3 }, homes: unlinked }),
        dialect,
      ).rows,
    );
    expect(parameters).toContain(NO_LINKED_SEQ);
    expect(parameters).not.toContain(3);
  });

  describe('relation $null', () => {
    const shown = (homes?: MemberReads): ShownTargets => ({
      kind: 'relation',
      siteId: SITE,
      members: [
        { modelId: MODEL, rowFilter: null },
        { modelId: HOMED, rowFilter: null },
      ],
      source: { kind: 'heads', state: 'published' },
      ...(homes ? { homes } : {}),
      locales: { kind: 'any' },
      actor,
    });
    const condition = (shownTargets: ShownTargets): FilterNode => {
      const filter = parseFixtureQuery('filters[author][$notNull]=true').filter;
      if (filter?.kind !== 'condition') {
        throw new Error('expected one condition');
      }
      return { ...filter, shownTargets };
    };

    it('takes one target query when nothing is homed', () => {
      const { sql } = compile(compileFilter(condition(shown()), dialect));
      expect(occurrences(sql, 'join entries e')).toBe(1);
    });

    it('takes one target query per workspace when a member is homed', () => {
      const { sql, parameters } = compile(compileFilter(condition(shown(LIVE_HOMES)), dialect));
      expect(occurrences(sql, 'join entries e')).toBe(2);
      expect(parameters).toContain(HOME);
      expect(parameters).toContain(SITE);
    });

    it('reads a pinned homed target from its home at the linked number', () => {
      const pinned: ShownTargets = {
        ...(shown(PINNED_HOMES) as Extract<ShownTargets, { kind: 'relation' }>),
        source: { kind: 'snapshot', seq: 3 },
      };
      const { sql, parameters } = compile(compileFilter(condition(pinned), dialect));
      expect(occurrences(sql, 'from publication_log pl')).toBe(2);
      expect(parameters).toContain(7);
      expect(parameters).toContain(3);
    });
  });
});
