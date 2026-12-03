import { Type, type Static } from 'typebox';
import { PROMOTION_INCOMING_PAGE_LIMIT } from '../../../constants/promotion.js';
import { PromotedFromSchema } from '../../../content/promotion/format.js';
import { UuidSchema } from '../../schemas/adminIdentity.js';
import { ErrorResponseSchema } from '../../schemas/error.js';
import { Nullable, NullableString } from '../../schemas/publishing.js';

/**
 * /api/admin/promotion-export (plan promotion §4.1): what an instance pulling change sets reads from this one.
 * The pulling side (`content/promotion/client.ts`) reads these shapes; keep them in step.
 */

/** `GET /capabilities`. */
export const PromotionCapabilitiesSchema = Type.Object({
  shapioVersion: Type.String(),
  workspace: Type.Object({ key: Type.String(), name: Type.String() }),
  /** `<schemaId>:<version>` of this instance's current schema (shown only; never sent back). */
  schemaVersion: Type.String(),
  /** The workspace's newest snapshot number. */
  snapshot: Type.Integer({ minimum: 0 }),
  /** The caller's roles hold `changes.export` and nothing else; the pulling side warns when false. */
  exportOnly: Type.Boolean(),
});
export type PromotionCapabilities = Static<typeof PromotionCapabilitiesSchema>;

/** One shipped set in `GET /change-sets`. */
export const ShippedChangeSetSchema = Type.Object({
  id: UuidSchema,
  title: Type.String(),
  shippedAt: Type.String({ format: 'date-time' }),
  shippedSeq: Type.Integer({ minimum: 1 }),
  /** Items of the set as shipped (entry items count every locale). */
  counts: Type.Object({ entries: Type.Integer({ minimum: 0 }), schema: Type.Integer({ minimum: 0 }) }),
  /** The set's own provenance when it was pulled here from another instance. */
  promotedFrom: Nullable(PromotedFromSchema),
});
export type ShippedChangeSet = Static<typeof ShippedChangeSetSchema>;

export const ShippedChangeSetsPageSchema = Type.Object({
  items: Type.Array(ShippedChangeSetSchema),
  nextCursor: NullableString,
});
export type ShippedChangeSetsPage = Static<typeof ShippedChangeSetsPageSchema>;

export const ListShippedQuerySchema = Type.Object(
  {
    cursor: Type.Optional(Type.String({ maxLength: 500 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PROMOTION_INCOMING_PAGE_LIMIT })),
  },
  { additionalProperties: false },
);
export type ListShippedQuery = Static<typeof ListShippedQuerySchema>;

export const ChangeSetParamsSchema = Type.Object({ id: UuidSchema });
export type ChangeSetParams = Static<typeof ChangeSetParamsSchema>;

export const MediaParamsSchema = Type.Object({ id: UuidSchema, assetId: UuidSchema });
export type MediaParams = Static<typeof MediaParamsSchema>;

/** Response header carrying a media file's SHA-256 (hex); `content-length` carries its size. */
export const PROMOTION_SHA256_HEADER = 'shapio-content-sha256';

const errors = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  413: ErrorResponseSchema,
  429: ErrorResponseSchema,
};

export const capabilitiesSchema = { response: { 200: PromotionCapabilitiesSchema, ...errors } };

export const listShippedSchema = {
  querystring: ListShippedQuerySchema,
  response: { 200: ShippedChangeSetsPageSchema, ...errors },
};

/** 200 is NDJSON (`content/promotion/format.ts`), streamed: no response schema for it. */
export const bundleSchema = { params: ChangeSetParamsSchema, response: errors };

/** 200 is the file's bytes. */
export const mediaFileSchema = { params: MediaParamsSchema, response: errors };
