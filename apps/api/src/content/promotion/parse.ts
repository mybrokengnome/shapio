import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import {
  PROMOTION_ERRORS,
  PROMOTION_MAX_BUNDLE_BYTES,
  PROMOTION_MAX_DEFINITIONS,
  PROMOTION_MAX_ENTRY_ITEMS,
  PROMOTION_MAX_LINE_BYTES,
  PROMOTION_MAX_MEDIA_FILES,
} from '../../constants/promotion.js';
import { AppError } from '../../helpers/appError.js';
import { readFramedNdjson, type NdjsonFormat } from '../transfer/ndjson.js';
import {
  parsePromotionRecord,
  PROMOTION_RECORD_ORDER,
  PromotionBundleError,
  type PromotionDefinitionRecord,
  type PromotionEntryRecord,
  type PromotionHeaderRecord,
  type PromotionMediaAssetRecord,
  type PromotionMediaFolderRecord,
  type PromotionRecord,
} from './format.js';

/**
 * A promotion bundle read on the pulling instance (plan promotion §6, §8): every line checked against its
 * record schema with the byte, line, depth and record caps, the records in the format's order, held in memory
 * for the plan and the pull (at most the caller's `maxBytes`, PROMOTION_MAX_BUNDLE_BYTES on this instance). Over any cap is
 * `PROMOTION_TOO_LARGE`, found while reading, before anything is written.
 */
export type ParsedBundle = {
  header: PromotionHeaderRecord;
  locales: string[];
  definitions: PromotionDefinitionRecord[];
  folders: PromotionMediaFolderRecord[];
  assets: PromotionMediaAssetRecord[];
  entries: PromotionEntryRecord[];
  /** sha256 of the bytes read (`sha256:<hex>`). */
  digest: string;
};

export const bundleTooLarge = (message: string, details: Record<string, unknown> = {}) =>
  new AppError(413, PROMOTION_ERRORS.tooLarge, message, details);

const promotionFormat = (maxBytes: number): NdjsonFormat<PromotionRecord> => ({
  parse: parsePromotionRecord,
  invalid: (line, message) => new PromotionBundleError(line, message),
  limits: {
    maxBytes: Math.min(maxBytes, PROMOTION_MAX_BUNDLE_BYTES),
    maxLineBytes: PROMOTION_MAX_LINE_BYTES,
  },
  tooLarge: (what, line, limit) =>
    what === 'line'
      ? bundleTooLarge(`Bundle line ${line} is longer than ${limit} bytes`, { line, limit })
      : bundleTooLarge(
          `The bundle is larger than ${limit} bytes, the most this instance reads (PROMOTION_MAX_BUNDLE_BYTES)`,
          { limit },
        ),
});

type Counts = { definitions: number; media: number; entryItems: number };

/** Refuses a record past a count cap (definitions, media files, entry items). */
const assertCounts = (counts: Counts, line: number) => {
  if (counts.definitions > PROMOTION_MAX_DEFINITIONS) {
    throw bundleTooLarge(`The bundle has more than ${PROMOTION_MAX_DEFINITIONS} definitions`, { line });
  }
  if (counts.media > PROMOTION_MAX_MEDIA_FILES) {
    throw bundleTooLarge(`The bundle has more than ${PROMOTION_MAX_MEDIA_FILES} media files`, { line });
  }
  if (counts.entryItems > PROMOTION_MAX_ENTRY_ITEMS) {
    throw bundleTooLarge(`The bundle has more than ${PROMOTION_MAX_ENTRY_ITEMS} entry items`, { line });
  }
};

const hashing = (hash: ReturnType<typeof createHash>) =>
  new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });

type Collected = Omit<ParsedBundle, 'header' | 'digest'> & { header?: PromotionHeaderRecord };

const collect = (bundle: Collected, record: PromotionRecord, counts: Counts) => {
  switch (record.type) {
    case 'header':
      bundle.header = record;
      return;
    case 'locale':
      bundle.locales.push(record.code);
      return;
    case 'definition':
      counts.definitions += 1;
      bundle.definitions.push(record);
      return;
    case 'mediaFolder':
      bundle.folders.push(record);
      return;
    case 'mediaAsset':
      counts.media += 1;
      bundle.assets.push(record);
      return;
    case 'entry':
      counts.entryItems += record.locales.length;
      bundle.entries.push(record);
      return;
    case 'end':
      return;
  }
};

/** Reads and checks a whole bundle (see the type). Throws on the first bad line or the first cap exceeded. */
export const readPromotionBundle = async (
  input: Readable,
  maxBytes: number = PROMOTION_MAX_BUNDLE_BYTES,
): Promise<ParsedBundle> => {
  const hash = createHash('sha256');
  const bundle: Collected = { locales: [], definitions: [], folders: [], assets: [], entries: [] };
  const counts: Counts = { definitions: 0, media: 0, entryItems: 0 };
  let position = 0;
  const source = input.pipe(hashing(hash));
  input.on('error', (error) => source.destroy(error));
  for await (const { line, record } of readFramedNdjson(source, promotionFormat(maxBytes))) {
    const order = PROMOTION_RECORD_ORDER.indexOf(record.type);
    if (order < position) {
      throw new PromotionBundleError(
        line,
        `a ${record.type} record after the ${PROMOTION_RECORD_ORDER[position]} records`,
      );
    }
    position = order;
    collect(bundle, record, counts);
    assertCounts(counts, line);
  }
  return {
    ...bundle,
    header: bundle.header as PromotionHeaderRecord,
    digest: `sha256:${hash.digest('hex')}`,
  };
};
