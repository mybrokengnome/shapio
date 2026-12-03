import type { PromotionOverwrite } from '@shapio/client';
import { useState } from 'react';
import type { OverwriteChoices } from '../helpers/planState';

/**
 * What the person chose to replace on this workspace with the upstream's version: entry locales (`entryKey`)
 * and definitions (`definitionKey`), each with the hash of the state the dry run showed when it was chosen.
 */
export const useOverwriteChoices = () => {
  const [choices, setChoices] = useState<OverwriteChoices>(() => new Map());
  return {
    choices,
    /** Sets one choice (`overwrite`), or clears it (`null`). */
    setChoice: (key: string, overwrite: PromotionOverwrite | null) =>
      setChoices((current) => {
        const next = new Map(current);
        if (overwrite) {
          next.set(key, overwrite);
        } else {
          next.delete(key);
        }
        return next;
      }),
  };
};
