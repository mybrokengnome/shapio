import { Type, type Static } from 'typebox';
import { PromotedFromSchema } from '../../../content/promotion/format.js';
import { DateTimeSchema, IdParamsSchema, UuidSchema } from '../../schemas/adminIdentity.js';
import { Nullable, NullableString, VersionSchema } from '../../schemas/publishing.js';
import { OverwriteListSchema, PromotionPlanSchema, promotionErrors } from '../promotions/schemas.js';

/**
 * Schemas of `/api/admin/environments` (plan promotion §4.2). The read token is write-only: requests may send
 * it (or `${ENV:NAME}`), responses only say whether one is set (`hasSecret`, `secretEnvRef`).
 */
const errors = promotionErrors;

const EnvironmentSchema = Type.Object({
  id: UuidSchema,
  name: Type.String(),
  position: Type.Integer(),
  url: Type.String(),
  upstreamSiteKey: Type.String(),
  hasSecret: Type.Boolean(),
  secretEnvRef: NullableString,
  secretUnreadable: Type.Boolean(),
  allowPrivateNetwork: Type.Boolean(),
  enabled: Type.Boolean(),
  createdBy: Nullable(UuidSchema),
  createdAt: DateTimeSchema,
  updatedAt: DateTimeSchema,
  version: Type.Integer(),
});

const EnvironmentFields = {
  name: Type.String({ minLength: 1, maxLength: 100 }),
  url: Type.String({ minLength: 1, maxLength: 2048 }),
  upstreamSiteKey: Type.String({ minLength: 1, maxLength: 64 }),
  token: Type.String({ maxLength: 4096 }),
  allowPrivateNetwork: Type.Optional(Type.Boolean()),
  enabled: Type.Optional(Type.Boolean()),
  position: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
};

const CreateEnvironmentBodySchema = Type.Object(EnvironmentFields, { additionalProperties: false });
export type CreateEnvironmentBody = Static<typeof CreateEnvironmentBodySchema>;

const UpdateEnvironmentBodySchema = Type.Object(
  {
    name: Type.Optional(EnvironmentFields.name),
    url: Type.Optional(EnvironmentFields.url),
    upstreamSiteKey: Type.Optional(EnvironmentFields.upstreamSiteKey),
    token: Type.Optional(EnvironmentFields.token),
    allowPrivateNetwork: EnvironmentFields.allowPrivateNetwork,
    enabled: EnvironmentFields.enabled,
    position: EnvironmentFields.position,
    expectedVersion: VersionSchema,
  },
  { additionalProperties: false },
);
export type UpdateEnvironmentBody = Static<typeof UpdateEnvironmentBodySchema>;

const TestResultSchema = Type.Object({
  ok: Type.Boolean(),
  checks: Type.Array(
    Type.Object({
      name: Type.Enum(['reach', 'version', 'workspace', 'exportOnly']),
      ok: Type.Boolean(),
      level: Type.Enum(['error', 'warning']),
      code: NullableString,
      message: Type.String(),
    }),
  ),
  upstream: Nullable(
    Type.Object({
      shapioVersion: Type.String(),
      workspace: Type.Object({ key: Type.String(), name: Type.String() }),
      schemaVersion: Type.String(),
      snapshot: Nullable(Type.Integer()),
      exportOnly: Type.Boolean(),
    }),
  ),
});

const IncomingSchema = Type.Object({
  id: UuidSchema,
  title: Type.String(),
  shippedAt: Type.String(),
  shippedSeq: Type.Integer(),
  counts: Type.Object({ entries: Type.Integer(), schema: Type.Integer() }),
  promotedFrom: Nullable(PromotedFromSchema),
  pulled: Nullable(Type.Object({ changeSetId: UuidSchema, status: Type.String() })),
});

const IncomingQuerySchema = Type.Object(
  { cursor: Type.Optional(Type.String({ maxLength: 1024 })) },
  { additionalProperties: false },
);
export type IncomingQuery = Static<typeof IncomingQuerySchema>;

const DryRunBodySchema = Type.Object(
  { changeSetId: UuidSchema, overwrite: Type.Optional(OverwriteListSchema) },
  { additionalProperties: false },
);
export type DryRunBody = Static<typeof DryRunBodySchema>;

export const listEnvironmentsSchema = { response: { 200: Type.Array(EnvironmentSchema), ...errors } };
export const getEnvironmentSchema = {
  params: IdParamsSchema,
  response: { 200: EnvironmentSchema, ...errors },
};
export const createEnvironmentSchema = {
  body: CreateEnvironmentBodySchema,
  response: { 201: EnvironmentSchema, ...errors },
};
export const updateEnvironmentSchema = {
  params: IdParamsSchema,
  body: UpdateEnvironmentBodySchema,
  response: { 200: EnvironmentSchema, ...errors },
};
export const deleteEnvironmentSchema = { params: IdParamsSchema, response: { 204: Type.Null(), ...errors } };
export const testEnvironmentSchema = {
  params: IdParamsSchema,
  response: { 200: TestResultSchema, ...errors },
};
export const incomingSchema = {
  params: IdParamsSchema,
  querystring: IncomingQuerySchema,
  response: {
    200: Type.Object({ items: Type.Array(IncomingSchema), nextCursor: NullableString }),
    ...errors,
  },
};
export const dryRunSchema = {
  params: IdParamsSchema,
  body: DryRunBodySchema,
  response: {
    200: Type.Object({
      ...PromotionPlanSchema.properties,
      /**
       * A set of this workspace already holds the upstream set (open, shipped or failed): its ID and status.
       * A pull would be refused (`PROMOTION_ALREADY_PULLED`); `ok` still describes the plan alone. Null otherwise.
       */
      alreadyPulled: Nullable(Type.Object({ changeSetId: UuidSchema, status: Type.String() })),
    }),
    ...errors,
  },
};
