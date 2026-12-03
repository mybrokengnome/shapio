import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  PROMOTION_ERRORS,
  PROMOTION_MAX_DEFINITIONS,
  PROMOTION_MAX_ENTRY_ITEMS,
  PROMOTION_MAX_LINE_BYTES,
  PROMOTION_MAX_RECORD_DEPTH,
} from '../../constants/promotion.js';
import {
  PROMOTION_FORMAT,
  PROMOTION_FORMAT_VERSION,
  toPromotionLine,
  type PromotionRecord,
} from './format.js';
import { readPromotionBundle } from './parse.js';

const header = (): PromotionRecord => ({
  type: 'header',
  format: PROMOTION_FORMAT,
  formatVersion: PROMOTION_FORMAT_VERSION,
  shapioVersion: '0.10.0',
  upstream: { url: 'https://dev.example', siteKey: 'main', schemaVersion: 's:1' },
  changeSet: {
    id: randomUUID(),
    title: 'Launch',
    description: '',
    shippedSeq: 3,
    shippedAt: new Date().toISOString(),
    promotedFrom: null,
  },
  counts: {},
});
const end = (): PromotionRecord => ({ type: 'end', counts: {} });
const entry = (locales: number): PromotionRecord => ({
  type: 'entry',
  id: randomUUID(),
  modelId: randomUUID(),
  singleton: false,
  locales: Array.from({ length: locales }, (_, index) => ({
    locale: `l${index}`,
    action: 'publish' as const,
    data: { f: 'x' },
    expectedHash: null,
    source: { revisionId: null, createdAt: null },
  })),
});
const streamOf = (lines: string[]) => Readable.from(lines.map((line) => Buffer.from(line)));
const read = (records: PromotionRecord[]) => readPromotionBundle(streamOf(records.map(toPromotionLine)));

describe('readPromotionBundle', () => {
  it('reads a framed bundle and its digest', async () => {
    const bundle = await read([header(), entry(2), end()]);
    expect(bundle.entries).toHaveLength(1);
    expect(bundle.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('refuses a bundle without its end record (a stopped download)', async () => {
    await expect(read([header(), entry(1)])).rejects.toMatchObject({ code: PROMOTION_ERRORS.bundleInvalid });
  });

  it('refuses records out of order', async () => {
    await expect(read([header(), entry(1), { type: 'locale', code: 'en' }, end()])).rejects.toMatchObject({
      code: PROMOTION_ERRORS.bundleInvalid,
    });
  });

  it('refuses a line over the line cap while it streams', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 'a');
    const lines = [toPromotionLine(header())];
    const huge = Readable.from(
      (function* () {
        yield Buffer.from(lines[0] ?? '');
        for (let i = 0; i <= PROMOTION_MAX_LINE_BYTES / chunk.length; i += 1) {
          yield chunk;
        }
      })(),
    );
    await expect(readPromotionBundle(huge)).rejects.toMatchObject({ code: PROMOTION_ERRORS.tooLarge });
  });

  it('refuses a record nested too deep', async () => {
    let deep: unknown = 'x';
    for (let i = 0; i < PROMOTION_MAX_RECORD_DEPTH + 2; i += 1) {
      deep = { d: deep };
    }
    const record = { ...(entry(1) as Extract<PromotionRecord, { type: 'entry' }>) };
    record.locales = [{ ...record.locales[0]!, data: deep as Record<string, unknown> }];
    await expect(read([header(), record, end()])).rejects.toMatchObject({ code: PROMOTION_ERRORS.tooLarge });
  });

  it('refuses more entry items than a pull takes', async () => {
    const records = [
      header(),
      ...Array.from({ length: PROMOTION_MAX_ENTRY_ITEMS / 1000 + 1 }, () => entry(1000)),
      end(),
    ];
    await expect(read(records)).rejects.toMatchObject({ code: PROMOTION_ERRORS.tooLarge });
  });

  it('refuses more definitions than a pull takes', async () => {
    const definitions = Array.from({ length: PROMOTION_MAX_DEFINITIONS + 1 }, (): PromotionRecord => ({
      type: 'definition',
      id: randomUUID(),
      kind: 'collection',
      scope: 'site',
      beforeHash: null,
      definition: null,
    }));
    await expect(read([header(), ...definitions, end()])).rejects.toMatchObject({
      code: PROMOTION_ERRORS.tooLarge,
    });
  });
});
