import { DEFINITION_KINDS, findInvalidText, INVALID_TEXT_MESSAGE } from '@shapio/schema';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { PROMOTION_ERRORS, PROMOTION_MAX_RECORD_DEPTH } from '../../constants/promotion.js';
import { AppError } from '../../helpers/appError.js';
import { nestsDeeperThan } from '../../helpers/jsonDepth.js';

/**
 * The promotion bundle (plan promotion §6): what an upstream instance sends for one shipped change set and an
 * instance pulling it reads. Newline-delimited JSON, one record per line, in this order: header, locales,
 * definitions, media folders, media assets, entries, end. Content is as stored upstream (keyed by stable field
 * IDs, item IDs as stored); revision IDs and times are provenance only and never become IDs here.
 *
 * The bundle is untrusted input: every line is parsed with a depth cap and checked against its record schema
 * before anything reads it; unknown record types are refused. JSON field names keep the code vocabulary
 * (`site`), as everywhere else; user-facing text says "workspace".
 *
 * Also here: the JSON the feature stores (`change_set_items.promotion`, `change_sets.promoted_from`,
 * `promotions.overwrite` and `promotions.media_written`), so every package reads one definition of each.
 */
export const PROMOTION_FORMAT = 'shapio-promotion';
export const PROMOTION_FORMAT_VERSION = 1;
export const PROMOTION_CONTENT_TYPE = 'application/x-ndjson';

const Uuid = Type.String({ format: 'uuid' });
const NullableUuid = Type.Union([Uuid, Type.Null()]);
const DateTime = Type.String({ minLength: 1, maxLength: 64 });
const NullableDateTime = Type.Union([DateTime, Type.Null()]);
const JsonObject = Type.Record(Type.String(), Type.Unknown());
const SiteKey = Type.String({ minLength: 1, maxLength: 64 });
const Url = Type.String({ minLength: 1, maxLength: 2048 });
const LocaleCode = Type.String({ minLength: 1, maxLength: 35 });
const Counts = Type.Record(Type.String(), Type.Integer({ minimum: 0 }));

/** `sha256:<hex>`: a content hash (`hash.ts`) or a definition hash (`hashDefinition`). */
export const PromotionHashSchema = Type.String({ pattern: '^sha256:[0-9a-f]{64}$' });
const NullableHash = Type.Union([PromotionHashSchema, Type.Null()]);

/** One instance a set passed through: where it shipped, as which set, in which snapshot. */
export const PromotionHopSchema = Type.Object(
  {
    /**
     * The environment of this workspace the set was pulled through, on the direct upstream's hop (the last of
     * `via`, or the origin when `via` is empty); null on every other hop, whose instance has no environment here.
     */
    environmentName: Type.Union([Type.String({ minLength: 1, maxLength: 100 }), Type.Null()]),
    /**
     * Taken from the upstream's own record, not checked here: every hop but the direct upstream's, whose URL
     * and workspace come from this workspace's environment.
     */
    reportedByUpstream: Type.Boolean(),
    url: Url,
    siteKey: SiteKey,
    changeSetId: Uuid,
    title: Type.String({ maxLength: 500 }),
    shippedSeq: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
export type PromotionHop = Static<typeof PromotionHopSchema>;

/** Hops kept in a set's provenance (a chain longer than this is refused). */
export const PROMOTION_MAX_HOPS = 32;

/** `change_sets.promoted_from`: the set's origin and every instance it passed through, oldest first. */
export const PromotedFromSchema = Type.Object(
  {
    origin: PromotionHopSchema,
    via: Type.Array(PromotionHopSchema, { maxItems: PROMOTION_MAX_HOPS }),
    /** The pull that created the set here. */
    promotionId: Uuid,
    /** sha256 of the bundle as received. */
    bundleDigest: PromotionHashSchema,
  },
  { additionalProperties: false },
);
export type PromotedFrom = Static<typeof PromotedFromSchema>;

/** Who pulled the set: the author of the revisions its items write at ship. */
export const PromotionActorSchema = Type.Object(
  { type: Type.Union([Type.Literal('admin'), Type.Literal('token')]), id: Uuid },
  { additionalProperties: false },
);
export type PromotionActor = Static<typeof PromotionActorSchema>;

/** Provenance of one item's data upstream (never written as an ID here). */
export const PromotionSourceSchema = Type.Object(
  { revisionId: NullableUuid, createdAt: NullableDateTime },
  { additionalProperties: false },
);
export type PromotionSource = Static<typeof PromotionSourceSchema>;

/**
 * `change_set_items.promotion` (plan promotion §5): what a pulled entry item publishes and the state of this
 * instance it expects. Null on every other item.
 */
export const PromotionItemSchema = Type.Object(
  {
    /** The content as stored upstream (storage form); null for an unpublish. */
    data: Type.Union([JsonObject, Type.Null()]),
    /** Hash of the content published upstream before the set shipped; null: nothing was published. */
    expectedHash: NullableHash,
    /** Chosen in the dry run: this instance's state then is what the ship expects instead. */
    overwrite: Type.Optional(Type.Object({ targetHash: NullableHash }, { additionalProperties: false })),
    source: PromotionSourceSchema,
    pulledBy: PromotionActorSchema,
    /**
     * The entry this item creates when the set ships: it does not exist here yet, so the item has no
     * `entry_id` until then (the ship creates the entry and fills it in).
     */
    newEntryId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);
export type PromotionItem = Static<typeof PromotionItemSchema>;

/**
 * The opaque pin of a state a dry run saw (`pin:<hex>`, see `promotionPin`): never a content hash, which a
 * reader could test guesses of hidden fields against.
 */
export const PromotionPinSchema = Type.String({ pattern: '^pin:[0-9a-f]{64}$' });

/** Overwrite an entry's locale here: the ship then expects the state the dry run saw (`targetPin`). */
export const PromotionEntryOverwriteSchema = Type.Object(
  { entryId: Uuid, locale: LocaleCode, targetPin: PromotionPinSchema },
  { additionalProperties: false },
);
export type PromotionEntryOverwrite = Static<typeof PromotionEntryOverwriteSchema>;

/**
 * Use the upstream's version of a definition the set's entries need where this instance's differs: the arrived
 * set updates it, from the version the dry run saw (`targetPin`).
 */
export const PromotionDefinitionOverwriteSchema = Type.Object(
  { definitionId: Uuid, targetPin: PromotionPinSchema },
  { additionalProperties: false },
);
export type PromotionDefinitionOverwrite = Static<typeof PromotionDefinitionOverwriteSchema>;

/** One entry of `promotions.overwrite` and of a pull request's `overwrite`: an entry's or a definition's. */
export const PromotionOverwriteSchema = Type.Union([
  PromotionEntryOverwriteSchema,
  PromotionDefinitionOverwriteSchema,
]);
export type PromotionOverwrite = Static<typeof PromotionOverwriteSchema>;

export const isEntryOverwrite = (overwrite: PromotionOverwrite): overwrite is PromotionEntryOverwrite =>
  'entryId' in overwrite;
export const isDefinitionOverwrite = (
  overwrite: PromotionOverwrite,
): overwrite is PromotionDefinitionOverwrite => 'definitionId' in overwrite;

/** `promotions.media_written`: storage keys a pull wrote, deleted again if it fails before creating assets. */
export const PromotionMediaWrittenSchema = Type.Array(Type.String({ minLength: 1, maxLength: 1024 }));
export type PromotionMediaWritten = Static<typeof PromotionMediaWrittenSchema>;

// ---- Bundle records ----

export const PromotionHeaderRecordSchema = Type.Object(
  {
    type: Type.Literal('header'),
    format: Type.Literal(PROMOTION_FORMAT),
    formatVersion: Type.Literal(PROMOTION_FORMAT_VERSION),
    shapioVersion: Type.String({ minLength: 1, maxLength: 64 }),
    upstream: Type.Object(
      {
        url: Url,
        siteKey: SiteKey,
        /** The upstream's `<schemaId>:<version>`, shown only: never sent back to any instance. */
        schemaVersion: Type.String({ minLength: 1, maxLength: 128 }),
      },
      { additionalProperties: false },
    ),
    changeSet: Type.Object(
      {
        id: Uuid,
        title: Type.String({ maxLength: 500 }),
        description: Type.String({ maxLength: 10_000 }),
        shippedSeq: Type.Integer({ minimum: 1 }),
        shippedAt: DateTime,
        /** The upstream set's own provenance (a set it pulled itself), so the origin is kept. */
        promotedFrom: Type.Union([PromotedFromSchema, Type.Null()]),
      },
      { additionalProperties: false },
    ),
    counts: Counts,
  },
  { additionalProperties: false },
);

export const PromotionLocaleRecordSchema = Type.Object(
  { type: Type.Literal('locale'), code: LocaleCode },
  { additionalProperties: false },
);

export const PromotionDefinitionRecordSchema = Type.Object(
  {
    type: Type.Literal('definition'),
    id: Uuid,
    /** What the definition is, so a deletion (null `definition`) still says what it removes. */
    kind: Type.Enum(DEFINITION_KINDS),
    /** `network`: shared with every workspace; `site`: the upstream workspace's own (lands on this one's). */
    scope: Type.Union([Type.Literal('network'), Type.Literal('site')]),
    /** Hash of the definition active at the set's base upstream; null: it did not exist. */
    beforeHash: NullableHash,
    /** The definition the set shipped; null: the set deleted it. */
    definition: Type.Union([JsonObject, Type.Null()]),
    /**
     * Not changed by the set: carried because the set's entries need it (their model, its family, the
     * components, interfaces and relation targets it uses), as it was right after the ship. `beforeHash` is
     * null. A pulling instance creates it when missing and refuses a different one unless told to take it.
     */
    dependency: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

export const PromotionMediaFolderRecordSchema = Type.Object(
  {
    type: Type.Literal('mediaFolder'),
    id: Uuid,
    parentId: NullableUuid,
    name: Type.String({ minLength: 1, maxLength: 255 }),
  },
  { additionalProperties: false },
);

export const PromotionMediaAssetRecordSchema = Type.Object(
  {
    type: Type.Literal('mediaAsset'),
    id: Uuid,
    folderId: NullableUuid,
    filename: Type.String({ minLength: 1, maxLength: 255 }),
    mimeType: Type.String({ minLength: 3, maxLength: 255 }),
    sizeBytes: Type.Integer({ minimum: 0 }),
    width: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    height: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    /** The file's SHA-256 (hex), what the download is verified against. */
    sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    alt: Type.String({ maxLength: 10_000 }),
    caption: Type.String({ maxLength: 10_000 }),
    focalX: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    focalY: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    visibility: Type.Union([Type.Literal('public'), Type.Literal('private')]),
    storageKey: Type.String({ minLength: 1, maxLength: 1024 }),
  },
  { additionalProperties: false },
);

/**
 * A media file a pulled set brings, as this instance stored it (`change_sets.promotion_media`): under a key
 * this instance chose (always `private/` until the set ships), with the type the file's bytes showed (never the
 * bundle's), the name cleaned as an upload's is. No asset row exists until the set ships.
 */
export const StagedMediaAssetSchema = Type.Object(
  {
    id: Uuid,
    folderId: NullableUuid,
    storageDriver: Type.String({ minLength: 1, maxLength: 32 }),
    storageKey: Type.String({ minLength: 1, maxLength: 1024 }),
    filename: Type.String({ minLength: 1, maxLength: 255 }),
    mimeType: Type.String({ minLength: 3, maxLength: 255 }),
    sizeBytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    alt: Type.String({ maxLength: 10_000 }),
    caption: Type.String({ maxLength: 10_000 }),
    focalX: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    focalY: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    /** The visibility the asset gets when the set ships (its file moves under that prefix then). */
    visibility: Type.Union([Type.Literal('public'), Type.Literal('private')]),
  },
  { additionalProperties: false },
);
export type StagedMediaAsset = Static<typeof StagedMediaAssetSchema>;

/** `change_sets.promotion_media`: the folders and files a pulled set creates when it ships. */
export const StagedMediaSchema = Type.Object(
  {
    folders: Type.Array(
      Type.Object(
        { id: Uuid, parentId: NullableUuid, name: Type.String({ minLength: 1, maxLength: 255 }) },
        { additionalProperties: false },
      ),
    ),
    assets: Type.Array(StagedMediaAssetSchema),
  },
  { additionalProperties: false },
);
export type StagedMedia = Static<typeof StagedMediaSchema>;

/** One locale of a bundle entry: what it publishes (or unpublishes) and the state it expects. */
export const PromotionEntryLocaleSchema = Type.Object(
  {
    locale: LocaleCode,
    action: Type.Union([Type.Literal('publish'), Type.Literal('unpublish')]),
    data: Type.Union([JsonObject, Type.Null()]),
    expectedHash: NullableHash,
    source: PromotionSourceSchema,
  },
  { additionalProperties: false },
);
export type PromotionEntryLocale = Static<typeof PromotionEntryLocaleSchema>;

export const PromotionEntryRecordSchema = Type.Object(
  {
    type: Type.Literal('entry'),
    id: Uuid,
    modelId: Uuid,
    /** A single type's entry: matched by model on the pulling instance (its entry ID may differ). */
    singleton: Type.Boolean(),
    locales: Type.Array(PromotionEntryLocaleSchema, { minItems: 1, maxItems: 1000 }),
  },
  { additionalProperties: false },
);

export const PromotionEndRecordSchema = Type.Object(
  { type: Type.Literal('end'), counts: Counts },
  { additionalProperties: false },
);

export type PromotionHeaderRecord = Static<typeof PromotionHeaderRecordSchema>;
export type PromotionLocaleRecord = Static<typeof PromotionLocaleRecordSchema>;
export type PromotionDefinitionRecord = Static<typeof PromotionDefinitionRecordSchema>;
export type PromotionMediaFolderRecord = Static<typeof PromotionMediaFolderRecordSchema>;
export type PromotionMediaAssetRecord = Static<typeof PromotionMediaAssetRecordSchema>;
export type PromotionEntryRecord = Static<typeof PromotionEntryRecordSchema>;
export type PromotionEndRecord = Static<typeof PromotionEndRecordSchema>;

export type PromotionRecord =
  | PromotionHeaderRecord
  | PromotionLocaleRecord
  | PromotionDefinitionRecord
  | PromotionMediaFolderRecord
  | PromotionMediaAssetRecord
  | PromotionEntryRecord
  | PromotionEndRecord;

const RECORD_SCHEMAS: Readonly<Record<PromotionRecord['type'], TSchema>> = {
  header: PromotionHeaderRecordSchema,
  locale: PromotionLocaleRecordSchema,
  definition: PromotionDefinitionRecordSchema,
  mediaFolder: PromotionMediaFolderRecordSchema,
  mediaAsset: PromotionMediaAssetRecordSchema,
  entry: PromotionEntryRecordSchema,
  end: PromotionEndRecordSchema,
};

/** The order records must come in (a record type may repeat; it never goes back to an earlier one). */
export const PROMOTION_RECORD_ORDER: readonly PromotionRecord['type'][] = [
  'header',
  'locale',
  'definition',
  'mediaFolder',
  'mediaAsset',
  'entry',
  'end',
];

/** A bundle line that is not a valid record (400). */
export class PromotionBundleError extends AppError {
  readonly line: number;

  constructor(line: number, message: string) {
    super(400, PROMOTION_ERRORS.bundleInvalid, `Bundle line ${line}: ${message}`, { line });
    this.name = 'PromotionBundleError';
    this.line = line;
  }
}

/** A bundle line nesting deeper than any valid record (413). */
export const recordTooDeep = (line: number) =>
  new AppError(
    413,
    PROMOTION_ERRORS.tooLarge,
    `Bundle line ${line} nests deeper than ${PROMOTION_MAX_RECORD_DEPTH} levels`,
    { line, limit: PROMOTION_MAX_RECORD_DEPTH },
  );

/** Parses and checks one bundle line: valid JSON, not too deep, valid text, a known record of its schema. */
export const parsePromotionRecord = (text: string, line: number): PromotionRecord => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PromotionBundleError(line, 'not valid JSON');
  }
  if (nestsDeeperThan(value, PROMOTION_MAX_RECORD_DEPTH)) {
    throw recordTooDeep(line);
  }
  const invalidText = findInvalidText(value);
  if (invalidText !== undefined) {
    throw new PromotionBundleError(line, `${invalidText} ${INVALID_TEXT_MESSAGE}`);
  }
  const type = (value as { type?: unknown } | null)?.type;
  const schema =
    typeof type === 'string' && Object.hasOwn(RECORD_SCHEMAS, type)
      ? RECORD_SCHEMAS[type as PromotionRecord['type']]
      : undefined;
  if (!schema) {
    throw new PromotionBundleError(line, `unknown record type ${JSON.stringify(type)}`);
  }
  const [error] = Value.Errors(schema, value);
  if (error) {
    throw new PromotionBundleError(line, `${type as string}${error.instancePath} ${error.message}`);
  }
  return value as PromotionRecord;
};

export const toPromotionLine = (record: PromotionRecord): string => `${JSON.stringify(record)}\n`;

/** Checks a stored value against one of the schemas above (a row read back is checked, never trusted). */
const checked =
  <S extends TSchema>(schema: S, what: string) =>
  (value: unknown): Static<S> => {
    const [error] = Value.Errors(schema, value);
    if (error) {
      throw new AppError(
        500,
        'PROMOTION_STORED_INVALID',
        `Stored ${what} is not valid: ${error.instancePath} ${error.message}`,
      );
    }
    return value as Static<S>;
  };

/** `change_set_items.promotion` as read from the database. */
export const readPromotionItem = checked(PromotionItemSchema, 'promotion item');
/** `change_sets.promoted_from` as read from the database. */
export const readPromotedFrom = checked(PromotedFromSchema, 'provenance');
/** `promotions.overwrite` as read from the database. */
export const readPromotionOverwrites = checked(Type.Array(PromotionOverwriteSchema), 'overwrite list');
/** `change_sets.promotion_media` as read from the database. */
export const readStagedMedia = checked(StagedMediaSchema, 'staged media');
/** `promotions.media_written` as read from the database. */
export const readPromotionMediaWritten = checked(PromotionMediaWrittenSchema, 'media list');
