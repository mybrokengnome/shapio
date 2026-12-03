import { Type, type Static } from 'typebox';
import { PROMOTION_STATUSES } from '../../../constants/promotion.js';
import {
  PromotedFromSchema,
  PromotionHashSchema,
  PromotionOverwriteSchema,
  PromotionPinSchema,
} from '../../../content/promotion/format.js';
import { DateTimeSchema, IdParamsSchema, UuidSchema } from '../../schemas/adminIdentity.js';
import { ErrorResponseSchema } from '../../schemas/error.js';
import { Nullable, NullableString } from '../../schemas/publishing.js';
import { LensEffectSchema, OlderClientsSchema } from '../usage/schemas.js';

/**
 * Schemas of `/api/admin/promotions` and of the plan a dry run returns (plan promotion §4.3, §7). The admin,
 * the client and the CLI read these shapes.
 */
const errors = {
  400: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  413: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
};
export const promotionErrors = errors;

const DefinitionPlanItemSchema = Type.Object({
  id: UuidSchema,
  kind: Type.String(),
  scope: Type.Union([Type.Literal('network'), Type.Literal('site')]),
  apiKey: NullableString,
  action: Type.Enum(['create', 'update', 'delete', 'skip', 'conflict']),
  reason: NullableString,
  baseVersion: Nullable(Type.Integer()),
  breaking: Type.Boolean(),
  destructive: Type.Boolean(),
  changes: Type.Array(
    Type.Object({
      kind: Type.String(),
      fieldId: NullableString,
      breaking: Type.Boolean(),
      destructive: Type.Boolean(),
    }),
  ),
  olderClientsEffects: Type.Array(LensEffectSchema),
  issues: Type.Array(Type.Object({ path: Type.String(), code: Type.String(), message: Type.String() })),
  before: Nullable(Type.Record(Type.String(), Type.Unknown())),
  after: Nullable(Type.Record(Type.String(), Type.Unknown())),
  /** Not changed by the set: its entries need it ("needed by this set's entries"). */
  dependency: Type.Boolean(),
  /**
   * Opaque pin of the definition here now (never its hash): send it back as `{ definitionId, targetPin }` in
   * `overwrite` to choose the upstream's version of exactly this state.
   */
  targetPin: PromotionPinSchema,
  /** The upstream's version was chosen over the different one here (the arrived set updates it). */
  overwrite: Type.Boolean(),
});

const EntryPlanItemSchema = Type.Object({
  entryId: UuidSchema,
  upstreamEntryId: UuidSchema,
  modelId: UuidSchema,
  modelApiKey: NullableString,
  /**
   * The entry's title under the schema the set forms (as the review shows it); null when it has none, the
   * caller may not read the title field, or the entry belongs to another workspace.
   */
  title: NullableString,
  locale: Type.String(),
  upstreamLocale: Type.String(),
  action: Type.Enum(['publish', 'unpublish']),
  /**
   * `restricted`: the caller may not read every field of this entry's model (row condition included), so the
   * plan says nothing about it (no reason, title, pin or fields; the upstream's entry ID and locale), whether or
   * not it exists here. Such a caller cannot pull the set.
   */
  status: Type.Enum(['added', 'updated', 'unchanged', 'conflict', 'restricted']),
  reason: NullableString,
  detail: NullableString,
  /**
   * Opaque pin of the published content here now: send it back as `{ entryId, locale, targetPin }`. Null for a
   * `restricted` item.
   */
  targetPin: Nullable(PromotionPinSchema),
  overwrite: Type.Boolean(),
  draftKept: Type.Boolean(),
  fields: Type.Array(
    Type.Object({
      fieldId: Type.String(),
      apiKey: Type.String(),
      label: Type.String(),
      before: Type.Unknown(),
      after: Type.Unknown(),
    }),
  ),
});

export const PromotionPlanSchema = Type.Object({
  upstream: Type.Object({
    url: Type.String(),
    siteKey: Type.String(),
    shapioVersion: Type.String(),
    schemaVersion: Type.String(),
    changeSet: Type.Object({
      id: UuidSchema,
      title: Type.String(),
      description: Type.String(),
      shippedSeq: Type.Integer(),
      shippedAt: Type.String(),
      promotedFrom: Nullable(PromotedFromSchema),
    }),
  }),
  bundleDigest: PromotionHashSchema,
  definitions: Type.Array(DefinitionPlanItemSchema),
  entries: Type.Array(EntryPlanItemSchema),
  media: Type.Object({
    files: Type.Array(
      Type.Object({
        assetId: UuidSchema,
        filename: Type.String(),
        mimeType: Type.String(),
        sizeBytes: Type.Integer(),
      }),
    ),
    folders: Type.Integer(),
    conflicts: Type.Array(
      Type.Object({
        assetId: UuidSchema,
        reason: Type.Enum(['otherWorkspace', 'checksum', 'typeNotAllowed']),
        detail: NullableString,
      }),
    ),
  }),
  permissions: Type.Object({
    refused: Type.Array(
      Type.Object({
        kind: Type.Enum(['model', 'definition', 'schema']),
        id: NullableString,
        apiKey: NullableString,
        action: Type.String(),
        message: Type.String(),
      }),
    ),
  }),
  acknowledgements: Type.Object({ breaking: Type.Boolean(), destructive: Type.Boolean() }),
  olderClients: OlderClientsSchema,
  target: Type.Object({
    schemaVersion: Type.Integer(),
    snapshot: Type.Integer(),
    openSetsTouchingSameDefinitions: Type.Array(
      Type.Object({ id: UuidSchema, title: Type.String(), definitionId: UuidSchema }),
    ),
  }),
  conflicts: Type.Integer(),
  ok: Type.Boolean(),
});

/**
 * What a pull keeps of its plan (per item its IDs and status, plus counts; no reason, field value, title, diff
 * or definition body): every user who may see the pull reads it, without the entry items of models they may
 * not read in full (counted in `restrictedEntries`). The dry run shows the rest, through the caller's rights.
 */
export const PromotionPlanSummarySchema = Type.Object({
  bundleDigest: PromotionHashSchema,
  ok: Type.Boolean(),
  conflicts: Type.Integer(),
  definitions: Type.Array(
    Type.Object({
      id: UuidSchema,
      kind: Type.String(),
      action: Type.Enum(['create', 'update', 'delete', 'skip', 'conflict']),
    }),
  ),
  entries: Type.Array(
    Type.Object({
      entryId: UuidSchema,
      modelId: UuidSchema,
      locale: Type.String(),
      action: Type.Enum(['publish', 'unpublish']),
      status: Type.Enum(['added', 'updated', 'unchanged', 'conflict', 'restricted']),
    }),
  ),
  restrictedEntries: Type.Integer({ minimum: 0 }),
  media: Type.Object({
    files: Type.Integer(),
    folders: Type.Integer(),
    conflicts: Type.Array(Type.Object({ assetId: UuidSchema, reason: Type.String() })),
  }),
  permissions: Type.Object({
    refused: Type.Array(Type.Object({ kind: Type.String(), id: NullableString, action: Type.String() })),
  }),
});

const PromotionSchema = Type.Object({
  id: UuidSchema,
  environmentId: Nullable(UuidSchema),
  environmentName: Type.String(),
  upstreamChangeSetId: UuidSchema,
  upstreamTitle: Type.String(),
  status: Type.Enum([...PROMOTION_STATUSES]),
  overwrite: Type.Array(PromotionOverwriteSchema),
  plan: Nullable(PromotionPlanSummarySchema),
  error: Nullable(
    Type.Object({ code: Type.String(), message: Type.String(), details: Type.Optional(Type.Unknown()) }),
  ),
  changeSetId: Nullable(UuidSchema),
  /** The pull is done and created no set: every item was already as the upstream set leaves it here. */
  nothingToChange: Type.Boolean(),
  requestedBy: Nullable(UuidSchema),
  requestedByToken: Nullable(UuidSchema),
  createdAt: DateTimeSchema,
  updatedAt: DateTimeSchema,
  finishedAt: Nullable(DateTimeSchema),
});

export const OverwriteListSchema = Type.Array(PromotionOverwriteSchema, { maxItems: 5000 });

const PullBodySchema = Type.Object(
  { environmentId: UuidSchema, changeSetId: UuidSchema, overwrite: Type.Optional(OverwriteListSchema) },
  { additionalProperties: false },
);
export type PullBody = Static<typeof PullBodySchema>;

const ListPromotionsQuerySchema = Type.Object(
  { changeSetId: Type.Optional(UuidSchema), environmentId: Type.Optional(UuidSchema) },
  { additionalProperties: false },
);
export type ListPromotionsQuery = Static<typeof ListPromotionsQuerySchema>;

export const pullSchema = { body: PullBodySchema, response: { 202: PromotionSchema, ...errors } };
export const listPromotionsSchema = {
  querystring: ListPromotionsQuerySchema,
  response: { 200: Type.Object({ items: Type.Array(PromotionSchema) }), ...errors },
};
export const getPromotionSchema = { params: IdParamsSchema, response: { 200: PromotionSchema, ...errors } };
export const cancelPromotionSchema = {
  params: IdParamsSchema,
  response: { 200: PromotionSchema, ...errors },
};
