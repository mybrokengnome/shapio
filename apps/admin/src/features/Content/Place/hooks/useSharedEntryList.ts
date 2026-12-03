import type { ContentListQuery } from '@shapio/client';
import { useEntryList } from '@/api/content';

/**
 * The home's published entries of a type whose shared entries live in another workspace (the server answers
 * from the home, published only). Status and author filters don't apply there, so a URL that carries them
 * from an earlier visit reads the whole list.
 */
export const useSharedEntryList = (modelKey: string, query: ContentListQuery) => {
  const { status: _status, author: _author, ...readQuery } = query;
  return useEntryList(modelKey, readQuery);
};
