import type { ResolvedModelDefinition } from '@shapio/schema';
import {
  GraphQLBoolean,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
  type GraphQLFieldConfigArgumentMap,
  type GraphQLFieldConfigMap,
} from 'graphql';
import { homedElsewhere } from '../../../content/homes.js';
import { AppError } from '../../../helpers/appError.js';
import * as deliveryWritesService from '../../../services/contentDeliveryWrites.js';
import * as contentPublishingService from '../../../services/contentPublishing.js';
import type { AdminEntryView } from '../../../services/contentReads.js';
import type { SchemaBuild } from './build.js';
import type { GraphqlContext } from './context.js';
import { modelInput, toWriteData } from './inputTypes.js';
import { deliveryCall } from './lensReads.js';
import { mutationName } from './names.js';
import { assertId, type RootField } from './operations.js';

/**
 * `createPage`, `updatePage`, `deletePage`, `publishPage`, `unpublishPage` (names from naming.ts). They call
 * the content services REST's delivery writes and publish endpoints call, under the same evaluator, and
 * return the entry's identity and state (`EntryState`), never values: writes create drafts. In a lens schema
 * (plan schema-lenses) names and inputs are the client's version's; the delivery write service translates
 * them in the limited form REST writes have (`LENS_WRITE_UNSUPPORTED` for fields that cannot be written).
 */
type EntryResult = deliveryWritesService.DeliveryWriteResult['data'];

const fromAdminView = (view: AdminEntryView): EntryResult => ({
  id: view.id,
  locale: view.locale,
  version: view.version,
  status: view.status,
  createdAt: view.createdAt,
  updatedAt: view.updatedAt,
  publishedAt: view.publishedAt,
});

const writeData = (build: SchemaBuild, model: ResolvedModelDefinition, args: Record<string, unknown>) =>
  args.data ? toWriteData(build, model, args.data as Record<string, unknown>) : {};

const missingExpectedVersion = () =>
  new AppError(
    400,
    'INVALID_INPUT',
    'expectedVersion is required: the version you loaded, or null to add a new locale',
  );

export const mutationFields = (
  build: SchemaBuild,
  model: ResolvedModelDefinition,
): GraphQLFieldConfigMap<unknown, GraphqlContext> => {
  // Shared entries are written in their home workspace only (plan shared-content, D5): no mutations elsewhere.
  // A request through an older cached document is still refused by the content services.
  if (homedElsewhere(build.snapshot, build.snapshot.siteId, model.id)) {
    return {};
  }
  const input = modelInput(build, model);
  const data: GraphQLFieldConfigArgumentMap = input ? { data: { type: input } } : {};
  const entry = build.fixed.entryState;
  const id = { id: { type: new GraphQLNonNull(GraphQLID) } };
  const locales = { locales: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) } };
  const fields: Record<string, RootField> = {
    [mutationName('create', model)]: {
      type: entry,
      description: `Creates a ${model.label} entry (a draft unless \`publish\` is true)`,
      args: { ...data, locale: { type: GraphQLString }, publish: { type: GraphQLBoolean } },
      resolve: async (_root, args, context) => {
        const { service, apiKey, clientRoute } = await deliveryCall(build, context, model);
        return (
          await deliveryWritesService.createDeliveryEntry(
            service,
            apiKey,
            {
              ...(args.locale ? { locale: args.locale as string } : {}),
              data: writeData(build, model, args),
              publish: Boolean(args.publish),
            },
            clientRoute,
          )
        ).data;
      },
    },
    [mutationName('update', model)]: {
      type: entry,
      description: 'Changes the given fields of the draft (a patch: omitted fields keep their values)',
      args: { ...id, ...data, locale: { type: GraphQLString }, expectedVersion: { type: GraphQLInt } },
      resolve: async (_root, args, context) => {
        if (!Object.hasOwn(args, 'expectedVersion')) {
          throw missingExpectedVersion();
        }
        const { service, apiKey, clientRoute } = await deliveryCall(build, context, model);
        return (
          await deliveryWritesService.updateDeliveryEntry(
            service,
            apiKey,
            assertId(args.id),
            {
              ...(args.locale ? { locale: args.locale as string } : {}),
              expectedVersion: (args.expectedVersion as number | null) ?? null,
              data: writeData(build, model, args),
            },
            clientRoute,
          )
        ).data;
      },
    },
    [mutationName('delete', model)]: {
      type: new GraphQLNonNull(GraphQLID),
      args: id,
      resolve: async (_root, args, context) => {
        const entryId = assertId(args.id);
        const { service, apiKey, clientRoute } = await deliveryCall(build, context, model);
        await deliveryWritesService.deleteDeliveryEntry(service, apiKey, entryId, clientRoute);
        return entryId;
      },
    },
  };
  for (const operation of ['publish', 'unpublish'] as const) {
    fields[mutationName(operation, model)] = {
      type: entry,
      description:
        operation === 'publish'
          ? 'Publishes the given locales (default: the default locale); with `expectedVersion`, only if that ' +
            "one locale's draft is still at it"
          : 'Unpublishes the given locales (default: the default locale)',
      args: {
        ...id,
        ...locales,
        ...(operation === 'publish' ? { expectedVersion: { type: GraphQLInt } } : {}),
      },
      resolve: async (_root, args, context) => {
        const { service, apiKey, clientRoute } = await deliveryCall(build, context, model);
        const entryId = assertId(args.id);
        // Through a lens: authorized as without a version first, then the entry checked against the lens.
        await deliveryWritesService.assertEntryThroughLens(service, apiKey, entryId, 'publish', clientRoute);
        const change =
          operation === 'publish'
            ? contentPublishingService.publishEntry
            : contentPublishingService.unpublishEntry;
        const view = await change(service, apiKey, entryId, {
          ...(args.locales ? { locales: args.locales as string[] } : {}),
          ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
        });
        return fromAdminView(view);
      },
    };
  }
  return fields;
};
