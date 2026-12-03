import { useMemo } from 'react';
import { useContentTargets, useEntryList } from '@/api/content';
import { useSharedEntryHomes, type SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import { withHome } from '../helpers/linkedEntryHome';
import { readsContentTargets, type RelationTargetInfo } from '../helpers/relationTargetLabel';
import { entryTitle, titleFieldOf } from '../helpers/titles';

const MAX_LOOKUP = 100;

/**
 * A linked entry as a relation shows it: its title (undefined: untitled), its own model's API ID, and the
 * workspace it lives in when it is a shared entry of another workspace (plan shared-content, D10).
 */
export type LinkedEntryLabel = { title: string | undefined; model: string; home?: SharedEntryHome };

const sortedLookup = (ids: readonly string[]) => [...ids.slice(0, MAX_LOOKUP)].sort();

/**
 * Titles and models of a relation's linked entries by ID, in one request: a model target's list
 * (`filters[id][$in]`), or for an interface or any entry the content-targets lookup by `ids`, which finds
 * each entry whatever its type (plan interfaces D11). Shared entries of another workspace resolve through the
 * same calls (the server answers from their home, published only), so one that isn't published there stays
 * unresolved; `targetHome` names that home for a model target, so the field can say so.
 */
export const useEntryLabels = (
  target: RelationTargetInfo,
  fieldId: string,
  ids: readonly string[],
  locale: string | null,
) => {
  const lookup = sortedLookup(ids);
  const model = target.kind === 'model' ? target.model : undefined;
  const { homeOf, homeOfKey } = useSharedEntryHomes();
  const title = model ? titleFieldOf(model) : undefined;
  const list = useEntryList(
    model?.apiKey ?? '',
    {
      filters: { id: { $in: lookup } },
      pageSize: Math.max(lookup.length, 1),
      ...(title ? { fields: [title.apiKey] } : {}),
      ...(locale && model?.localized ? { locale } : {}),
    },
    model !== undefined && lookup.length > 0,
  );
  const crossType = readsContentTargets(target);
  const targets = useContentTargets(
    { field: fieldId, ids: lookup, ...(locale ? { locale } : {}) },
    crossType && lookup.length > 0,
  );
  const listItems = list.data?.items;
  const targetItems = targets.data?.items;
  const byId = useMemo(() => {
    const labels = new Map<string, LinkedEntryLabel>();
    if (model) {
      for (const item of listItems ?? []) {
        labels.set(item.id, withHome({ title: entryTitle(model, item.data), model: item.model }, homeOfKey));
      }
    } else if (crossType) {
      for (const item of targetItems ?? []) {
        labels.set(
          item.id,
          withHome({ title: item.title?.trim() || undefined, model: item.model }, homeOfKey),
        );
      }
    }
    return labels;
  }, [model, crossType, listItems, targetItems, homeOfKey]);
  const query = model ? list : targets;
  return {
    byId,
    /** The target's types by API ID, as the server named them (interface and any-entry targets). */
    members: targets.data?.members,
    /** A model target whose shared entries live in another workspace: that home. */
    targetHome: homeOf(model?.id),
    isLoading: query.isPending && lookup.length > 0 && (model !== undefined || crossType),
    error: query.error,
  };
};
