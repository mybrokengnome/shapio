import { useSharedEntryHomes, type SharedEntryHome } from './useSharedEntryHomes';

/**
 * The home workspace of a content type whose entries live in another workspace (plan shared-content, D10):
 * there they are created, edited, and published; here they are read-only (the server allows only reads).
 * Undefined for a type homed here or without a home. Content screens decide their read-only mode from it.
 */
export const useSharedEntryHome = (modelId: string | undefined): { home: SharedEntryHome | undefined } => {
  const { homeOf } = useSharedEntryHomes();
  return { home: homeOf(modelId) };
};
