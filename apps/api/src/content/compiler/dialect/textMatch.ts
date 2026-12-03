import type { RawBuilder } from 'kysely';
import type { TextMatches } from '../../../db/sql/text.js';
import type { TextMatchOperator } from './types.js';

/** A case-sensitive text filter on a field's text, as the dialect's text primitives write it (`db/sql/text.ts`). */
export const textMatch = (
  matches: TextMatches,
  value: RawBuilder<unknown>,
  operator: TextMatchOperator,
  text: string,
): RawBuilder<unknown> => {
  switch (operator) {
    case '$startsWith':
      return matches.startsWith(value, text);
    case '$endsWith':
      return matches.endsWith(value, text);
    case '$notContains':
      return matches.notContains(value, text);
    default:
      return matches.contains(value, text);
  }
};
