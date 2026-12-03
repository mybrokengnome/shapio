import type { FieldDefinition } from '@shapio/schema';
import type { ContentData } from '../../db/contentData.js';
import { componentLookupOf, ITEM_ID_KEY, type ComponentLookup } from '../itemIds.js';
import type { ContentModel } from '../model.js';
import { assertBundleItemIds } from '../transfer/bundleItemIds.js';
import type { EntryRecord } from '../transfer/format.js';
import { COMPONENT_KEY } from '../validator/index.js';
import { readPromotionItem } from './format.js';

/**
 * Pulled change set items (plan promotion §5) as the rest of the change set code reads them. A pulled item
 * whose entry does not exist on this instance yet has no `entry_id` until the set ships: the ship creates the
 * entry (with this instance's creation time) and fills it in. Until then the entry's ID is the item's
 * `promotion.newEntryId`.
 */
type ItemRow = { entry_id: string | null; promotion: unknown };

/** The entry an item publishes: its `entry_id`, or the one a pulled item creates when the set ships. */
export const itemEntryIdOf = (item: ItemRow): string =>
  item.entry_id ?? (item.promotion ? (readPromotionItem(item.promotion).newEntryId ?? '') : '');

/** The item's entry does not exist yet: the ship creates it. */
export const createsEntryAtShip = (item: ItemRow): boolean =>
  item.entry_id === null && item.promotion !== null;

/** A pulled item the puller chose to ship over changes made here since (the dry run's overwrite choice). */
export const overwritesHere = (item: { promotion: unknown }): boolean =>
  item.promotion !== null && readPromotionItem(item.promotion).overwrite !== undefined;

/**
 * The item-ID check of the transfer bundle (malformed or repeated `__id`s refuse the item), on one pulled
 * document: it reads only the entry ID and the documents, so the rest of the record stays empty. Run by the
 * dry run and again when the item ships.
 */
export const assertPulledItemIds = (
  model: ContentModel,
  entryId: string,
  locale: string,
  data: Readonly<ContentData>,
): void => {
  const record = { id: entryId, heads: [{ locale, state: 'published', data }], revisions: [] };
  assertBundleItemIds(model, record as unknown as EntryRecord, componentLookupOf(model.components));
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One object of `fields` with only their keys (and the item keys `meta` allows), its components walked too. */
const keepFields = (
  fields: readonly FieldDefinition[],
  value: Record<string, unknown>,
  lookup: ComponentLookup,
  meta: readonly string[],
): Record<string, unknown> => {
  const output: Record<string, unknown> = {};
  for (const key of meta) {
    if (key in value) {
      output[key] = value[key];
    }
  }
  for (const field of fields) {
    if (field.id in value) {
      output[field.id] = keepField(field, value[field.id], lookup);
    }
  }
  return output;
};

const keepItems = (value: unknown, each: (item: Record<string, unknown>) => Record<string, unknown>) =>
  Array.isArray(value)
    ? (value as unknown[]).map((item) => (isObject(item) ? each(item) : item))
    : isObject(value)
      ? each(value)
      : value;

const keepField = (field: FieldDefinition, value: unknown, lookup: ComponentLookup): unknown => {
  if (field.type === 'component') {
    const component = lookup(field.settings.component);
    return component
      ? keepItems(value, (item) => keepFields(component.fields, item, lookup, [ITEM_ID_KEY]))
      : value;
  }
  if (field.type === 'dynamiczone') {
    return keepItems(value, (item) => {
      const component = typeof item[COMPONENT_KEY] === 'string' ? lookup(item[COMPONENT_KEY]) : undefined;
      return component ? keepFields(component.fields, item, lookup, [ITEM_ID_KEY, COMPONENT_KEY]) : item;
    });
  }
  return value;
};

/**
 * Pulled data with only the keys the model has (security review): the validator keeps keys it does not know
 * (values of removed fields stay on a revision), so data from another instance is cut to the model's fields,
 * at every component level, before it is validated and written. Nothing the upstream adds reaches a revision.
 */
export const dropUnknownKeys = (
  model: Pick<ContentModel, 'definition' | 'components'>,
  data: Readonly<ContentData>,
): ContentData => keepFields(model.definition.fields, data, componentLookupOf(model.components), []);
