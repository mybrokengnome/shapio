import { describe, expect, it } from 'vitest';
import { PROMOTION_MAX_RECORD_DEPTH } from '../../constants/promotion.js';
import { AppError } from '../../helpers/appError.js';
import {
  parsePromotionRecord,
  PROMOTION_FORMAT,
  PROMOTION_FORMAT_VERSION,
  PromotionBundleError,
  readPromotedFrom,
  readPromotionItem,
  readPromotionMediaWritten,
  readPromotionOverwrites,
  toPromotionLine,
  type PromotionRecord,
} from './format.js';

const ID = '0f9a3c64-3b51-4a43-9d1f-6f5b8f2a9c10';
const OTHER = '6a1d2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const HASH = `sha256:${'a'.repeat(64)}`;

const hop = {
  environmentName: null,
  reportedByUpstream: false,
  url: 'https://dev.example.com',
  siteKey: 'main',
  changeSetId: ID,
  title: 'Launch',
  shippedSeq: 12,
};

const records: PromotionRecord[] = [
  {
    type: 'header',
    format: PROMOTION_FORMAT,
    formatVersion: PROMOTION_FORMAT_VERSION,
    shapioVersion: '0.10.0',
    upstream: { url: 'https://staging.example.com', siteKey: 'main', schemaVersion: `${OTHER}:7` },
    changeSet: {
      id: OTHER,
      title: 'Launch',
      description: '',
      shippedSeq: 40,
      shippedAt: '2026-12-02T10:00:00.000000Z',
      promotedFrom: {
        origin: hop,
        via: [{ ...hop, environmentName: 'Dev', url: 'https://staging.example.com', changeSetId: OTHER }],
        promotionId: ID,
        bundleDigest: HASH,
      },
    },
    counts: { entries: 1 },
  },
  { type: 'locale', code: 'en' },
  {
    type: 'definition',
    id: ID,
    kind: 'collection',
    scope: 'site',
    beforeHash: null,
    definition: { id: ID, kind: 'collection' },
  },
  { type: 'definition', id: OTHER, kind: 'component', scope: 'network', beforeHash: HASH, definition: null },
  { type: 'mediaFolder', id: ID, parentId: null, name: 'Covers' },
  {
    type: 'mediaAsset',
    id: OTHER,
    folderId: ID,
    filename: 'cover.png',
    mimeType: 'image/png',
    sizeBytes: 10,
    width: 1,
    height: 1,
    sha256: 'b'.repeat(64),
    alt: '',
    caption: '',
    focalX: null,
    focalY: null,
    visibility: 'public',
    storageKey: `public/${OTHER}/cover.png`,
  },
  {
    type: 'entry',
    id: ID,
    modelId: OTHER,
    singleton: false,
    locales: [
      {
        locale: 'en',
        action: 'publish',
        data: { title: 'Hello' },
        expectedHash: HASH,
        source: { revisionId: OTHER, createdAt: '2026-12-01T09:00:00.000000Z' },
      },
      {
        locale: 'de',
        action: 'unpublish',
        data: null,
        expectedHash: null,
        source: { revisionId: null, createdAt: null },
      },
    ],
  },
  { type: 'end', counts: { entries: 1 } },
];

const lineOf = (value: unknown) => JSON.stringify(value);

describe('promotion bundle records', () => {
  it.each(records.map((record) => [record.type, record] as const))(
    'round-trips a %s record',
    (_type, record) => {
      const line = toPromotionLine(record);
      expect(line.endsWith('\n')).toBe(true);
      expect(parsePromotionRecord(line.trimEnd(), 3)).toEqual(record);
    },
  );

  it('refuses lines that are not JSON, unknown types, and inherited property names as types', () => {
    expect(() => parsePromotionRecord('{nope', 2)).toThrow(PromotionBundleError);
    expect(() => parsePromotionRecord(lineOf({ type: 'webhook' }), 2)).toThrow(/unknown record type/);
    expect(() => parsePromotionRecord(lineOf({ type: 'toString' }), 2)).toThrow(/unknown record type/);
    expect(() => parsePromotionRecord('null', 2)).toThrow(/unknown record type/);
  });

  it('refuses extra properties, bad IDs, bad hashes, and another format', () => {
    const entry = records.find((record) => record.type === 'entry');
    expect(() => parsePromotionRecord(lineOf({ ...entry, extra: 1 }), 5)).toThrow(PromotionBundleError);
    expect(() => parsePromotionRecord(lineOf({ ...entry, id: 'not-a-uuid' }), 5)).toThrow(/entry\/id/);
    const header = records[0] as Extract<PromotionRecord, { type: 'header' }>;
    expect(() => parsePromotionRecord(lineOf({ ...header, format: 'shapio-export' }), 1)).toThrow(
      PromotionBundleError,
    );
    const definition = { ...records[3], beforeHash: 'md5:abc' };
    expect(() => parsePromotionRecord(lineOf(definition), 4)).toThrow(/beforeHash/);
    expect(() => parsePromotionRecord(lineOf({ ...records[3], kind: 'model' }), 4)).toThrow(/kind/);
  });

  it('refuses an entry without locales and a hop list past its cap', () => {
    const entry = records.find((record) => record.type === 'entry');
    expect(() => parsePromotionRecord(lineOf({ ...entry, locales: [] }), 5)).toThrow(PromotionBundleError);
    const header = records[0] as Extract<PromotionRecord, { type: 'header' }>;
    const promotedFrom = { ...header.changeSet.promotedFrom, via: Array.from({ length: 33 }, () => hop) };
    expect(() =>
      parsePromotionRecord(lineOf({ ...header, changeSet: { ...header.changeSet, promotedFrom } }), 1),
    ).toThrow(PromotionBundleError);
  });

  it('refuses a record nesting deeper than the cap with 413, before reading it as a record', () => {
    let deep: unknown = 'leaf';
    for (let level = 0; level < PROMOTION_MAX_RECORD_DEPTH; level += 1) {
      deep = { x: deep };
    }
    try {
      parsePromotionRecord(lineOf({ type: 'entry', deep }), 9);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).statusCode).toBe(413);
      expect((error as AppError).code).toBe('PROMOTION_TOO_LARGE');
    }
  });

  it('names the line in the error', () => {
    expect(() => parsePromotionRecord('{nope', 17)).toThrow(/Bundle line 17/);
  });
});

describe('stored promotion JSON', () => {
  const item = {
    data: { title: 'Hello' },
    expectedHash: null,
    overwrite: { targetHash: HASH },
    source: { revisionId: OTHER, createdAt: '2026-12-01T09:00:00.000000Z' },
    pulledBy: { type: 'admin', id: ID },
  };

  it('reads valid values back as they are', () => {
    expect(readPromotionItem(item)).toEqual(item);
    const header = records[0] as Extract<PromotionRecord, { type: 'header' }>;
    expect(readPromotedFrom(header.changeSet.promotedFrom)).toEqual(header.changeSet.promotedFrom);
    expect(
      readPromotionOverwrites([{ entryId: ID, locale: 'en', targetPin: `pin:${'1'.repeat(64)}` }]),
    ).toHaveLength(1);
    expect(readPromotionMediaWritten(['public/a/b.png'])).toEqual(['public/a/b.png']);
  });

  it('fails closed on a stored value of the wrong shape', () => {
    expect(() => readPromotionItem({ ...item, pulledBy: { type: 'system', id: ID } })).toThrow(AppError);
    expect(() => readPromotionItem({ ...item, expectedHash: 'x' })).toThrow(/expectedHash/);
    expect(() => readPromotionOverwrites({})).toThrow(AppError);
    expect(() => readPromotionMediaWritten([''])).toThrow(AppError);
  });
});
