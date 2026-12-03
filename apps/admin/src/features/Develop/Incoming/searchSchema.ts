import { z } from 'zod';

/**
 * `/changes/incoming/:environmentId?cursor=&set=`: the page of the upstream's list, and the upstream set whose
 * dry run is open (bookmarkable; the back button closes it).
 */
export const incomingSearchSchema = z.object({
  cursor: z.string().max(500).optional().catch(undefined),
  set: z.guid().optional().catch(undefined),
});

export type IncomingSearch = z.infer<typeof incomingSearchSchema>;
