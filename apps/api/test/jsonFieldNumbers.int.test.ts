import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { componentLookupOf } from '../src/content/itemIds.js';
import { resolveModelById, type ContentModel } from '../src/content/model.js';
import { promotionContentHash } from '../src/content/promotion/hash.js';
import { fieldsWithoutItemIds } from '../src/content/withoutItemIds.js';
import { createDefinition, expectStatus, fieldIdOf, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/**
 * Numbers inside `json` values read back with the same JavaScript types on every database: a JSON number is
 * a number (an integer beyond 2^53 rounded as `JSON.parse` rounds it, as PostgreSQL and SQLite read it), and
 * a decimal string stays a string. MySQL used to read such an integer as a string (its driver's big-number
 * option reached JSON values), so a pulled entry's content hash differed between a PostgreSQL upstream and a
 * MySQL target. Through the real content routes, at the top level, nested, in lists, and in components.
 */

/** The request body as text: the literals are exactly these, whatever JavaScript would round them to. */
const BODY = `{
  "locale": "en",
  "data": {
    "payload": {
      "big": 12345678901234567,
      "negative": -12345678901234567,
      "float": 1.7976931348623157e308,
      "small": 3.25,
      "decimal": "12345678901234567890.123",
      "list": [12345678901234567, -9007199254740993, "9007199254740993"],
      "nested": { "deep": [{ "big": 98765432109876543 }] }
    },
    "rows": [{ "value": { "big": 12345678901234567, "list": [-12345678901234567] } }]
  }
}`;

/** What every database reads back: `JSON.parse` of the same text. */
const PAYLOAD = (JSON.parse(BODY) as { data: { payload: unknown } }).data.payload;
const ROW_VALUE = (JSON.parse(BODY) as { data: { rows: Array<{ value: unknown }> } }).data.rows[0]?.value;

describe('large and precise numbers inside json values', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let token: string;
  let model: ModelBody;
  let row: ModelBody;
  let entryId: string;

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    token = await createRoleToken(database.current.db);
    const admin = schemaClient(testApp.app, token);
    row = await createDefinition(
      admin,
      {
        kind: 'component',
        apiKey: 'numberRow',
        label: 'Number row',
        fields: [{ apiKey: 'value', label: 'Value', type: 'json' }],
      },
      'components',
    );
    model = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'measurement',
      label: 'Measurement',
      fields: [
        { apiKey: 'payload', label: 'Payload', type: 'json' },
        {
          apiKey: 'rows',
          label: 'Rows',
          type: 'component',
          settings: { component: row.definition.id, repeatable: true },
        },
      ],
    });
    entryId = expectStatus(
      await testApp.app.inject({
        method: 'POST',
        url: '/api/admin/content/measurement',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: BODY,
      }),
      201,
    ).json<{ id: string }>().id;
    expectStatus(
      await testApp.app.inject({
        method: 'POST',
        url: `/api/admin/content/measurement/${entryId}/publish`,
        headers: { authorization: `Bearer ${token}` },
        payload: { locales: ['en'] },
      }),
      200,
    );
  });

  afterAll(async () => {
    await testApp?.app.close();
  });

  it('reads the same values and types through the admin and delivery routes', async () => {
    for (const url of [
      `/api/admin/content/measurement/${entryId}?locale=en`,
      `/api/content/measurements/${entryId}`,
    ]) {
      const read = expectStatus(
        await testApp.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } }),
        200,
      ).json<{ data: { payload: unknown; rows: Array<{ value: unknown }> } }>();
      expect(read.data.payload).toStrictEqual(PAYLOAD);
      expect(read.data.rows.map((item) => item.value)).toStrictEqual([ROW_VALUE]);
      const payload = read.data.payload as Record<string, unknown>;
      expect(payload.big).toBe(12345678901234568);
      expect(payload.negative).toBe(-12345678901234568);
      expect(payload.float).toBe(Number.MAX_VALUE);
      expect(payload.decimal).toBe('12345678901234567890.123');
    }
  });

  it('gives the stored content the same content hash as the values JSON.parse reads', async () => {
    const snapshot = await testApp.app.schemaRegistry.getSnapshot();
    const content = resolveModelById(snapshot, model.definition.id) as ContentModel;
    const heads = await database.current.db
      .selectFrom('entry_heads')
      .select(['state', 'data'])
      .where('entry_id', '=', entryId)
      .execute();
    expect(heads.map((head) => head.state).sort()).toEqual(['draft', 'published']);
    const expected = {
      [fieldIdOf(model, 'payload')]: PAYLOAD,
      [fieldIdOf(model, 'rows')]: [{ [fieldIdOf(row, 'value')]: ROW_VALUE }],
    };
    for (const head of heads) {
      const data = head.data as Record<string, unknown>;
      expect(
        fieldsWithoutItemIds(content.definition.fields, data, componentLookupOf(content.components)),
      ).toStrictEqual(expected);
      expect(promotionContentHash(data, content)).toBe(promotionContentHash(expected, content));
    }
  });
});
