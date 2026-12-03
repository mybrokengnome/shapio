import type { DefinitionCategory } from '@shapio/schema';
import { Type } from 'typebox';
import {
  AcknowledgementSchema,
  ActiveDefinitionSchema,
  ChangeJobSchema,
  DefinitionScopeSchema,
  ChangeOutcomeSchema,
  ChangePlanSchema,
  definitionInputFor,
  IdParamsSchema,
  ImpactSchema,
  RevisionListItemSchema,
  RevisionSummarySchema,
  StableIdSchema,
} from '../../schemas/schemaRegistry.js';
import { LensEffectSchema, OlderClientsSchema } from '../usage/schemas.js';

const closed = { additionalProperties: false } as const;
const ExpectedVersion = Type.Integer({ minimum: 1 });

/**
 * The home workspace of a shared content type's entries (plan shared-content, D1): every workspace reads and
 * links to them there. Null: each workspace has its own entries. A kind shows its root's.
 */
const HomeSchema = Type.Union([
  Type.Object({ siteId: Type.String(), key: Type.String(), name: Type.String() }),
  Type.Null(),
]);

/** Route schemas for one definition category (models: collections + singletons; components; interfaces). */
export const definitionRouteSchemas = (category: DefinitionCategory) => {
  const definition = definitionInputFor(category);
  const outcome = { 200: ChangeOutcomeSchema, 201: ChangeOutcomeSchema, 202: ChangeOutcomeSchema };
  const preview = {
    200: Type.Object({
      plan: ChangePlanSchema,
      impact: ImpactSchema,
      /** Per change of `plan.changes`, in order: what a client on the version before it sees. */
      olderClientsEffects: Type.Array(LensEffectSchema),
      /** Readers on older schema versions and what they see once the change is live (plan schema-lenses). */
      olderClients: OlderClientsSchema,
    }),
  };
  /** Where a create lands: the request's site (default) or every site (`network`). */
  const scope = { scope: Type.Optional(DefinitionScopeSchema) };
  return {
    list: {
      querystring: Type.Object(scope, closed),
      response: {
        200: Type.Object({
          items: Type.Array(
            Type.Intersect([
              ActiveDefinitionSchema,
              Type.Object({
                /** The change still running its prerequisites, if any (the Models list shows it). */
                pendingChange: Type.Union([
                  Type.Object({ id: Type.String(), status: Type.String() }),
                  Type.Null(),
                ]),
                home: HomeSchema,
              }),
            ]),
          ),
        }),
      },
    },
    get: {
      params: IdParamsSchema,
      response: {
        200: Type.Intersect([
          ActiveDefinitionSchema,
          Type.Object({ pendingChange: Type.Union([ChangeJobSchema, Type.Null()]), home: HomeSchema }),
        ]),
      },
    },
    create: {
      body: Type.Object({ definition, ...scope, ...AcknowledgementSchema }, closed),
      response: outcome,
    },
    planCreate: { body: Type.Object({ definition, ...scope }, closed), response: preview },
    update: {
      params: IdParamsSchema,
      body: Type.Object({ definition, expectedVersion: ExpectedVersion, ...AcknowledgementSchema }, closed),
      response: outcome,
    },
    planUpdate: {
      params: IdParamsSchema,
      body: Type.Object({ definition, expectedVersion: ExpectedVersion }, closed),
      response: preview,
    },
    remove: {
      params: IdParamsSchema,
      querystring: Type.Object(
        {
          expectedVersion: ExpectedVersion,
          /** Deleting a definition removes its API (a breaking change), like `schema apply --prune`. */
          acknowledgeBreaking: Type.Optional(Type.Boolean()),
        },
        closed,
      ),
      response: outcome,
    },
    changeScope: {
      params: IdParamsSchema,
      body: Type.Object(
        {
          scope: DefinitionScopeSchema,
          /** For `site`: the site to keep it on (default: the request's site). */
          siteId: Type.Optional(Type.String({ format: 'uuid' })),
          /** The definition's active version (409 when it moved). */
          version: ExpectedVersion,
        },
        closed,
      ),
      response: {
        200: Type.Object({
          status: Type.Union([Type.Literal('activated'), Type.Literal('unchanged')]),
          definitionId: Type.String(),
          scope: DefinitionScopeSchema,
          siteId: Type.Union([Type.String(), Type.Null()]),
          version: Type.Integer(),
          schemaVersion: Type.Integer(),
        }),
      },
    },
    changeHome: {
      params: IdParamsSchema,
      body: Type.Object(
        {
          /** The workspace (ID) whose entries every workspace reads; null clears the home. */
          siteId: Type.Union([Type.String({ format: 'uuid' }), Type.Null()]),
          /** The definition's active version (409 when it moved). */
          version: ExpectedVersion,
        },
        closed,
      ),
      response: {
        200: Type.Object({
          status: Type.Union([Type.Literal('activated'), Type.Literal('unchanged')]),
          definitionId: Type.String(),
          home: HomeSchema,
          version: Type.Integer(),
          schemaVersion: Type.Integer(),
        }),
      },
    },
    listRevisions: {
      params: IdParamsSchema,
      response: { 200: Type.Object({ items: Type.Array(RevisionListItemSchema) }) },
    },
    getRevision: {
      params: Type.Object({ id: StableIdSchema, revisionId: StableIdSchema }),
      response: { 200: Type.Intersect([RevisionSummarySchema, Type.Object({ definition: Type.Unknown() })]) },
    },
    listChanges: {
      params: IdParamsSchema,
      response: { 200: Type.Object({ items: Type.Array(ChangeJobSchema) }) },
    },
  };
};
