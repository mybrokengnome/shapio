export type RevisionLink = { id: string; parent_revision_id: string | null };

/**
 * Revision IDs grouped by generation, newest generation first: every revision comes in an earlier group than
 * its parent, so deleting the groups in order never removes a parent while a child still points at it (MySQL
 * checks the self-referencing foreign key row by row inside one DELETE). A revision whose parent is not in
 * the list counts as a root.
 */
export const generationsNewestFirst = (revisions: readonly RevisionLink[]): string[][] => {
  const parentOf = new Map(revisions.map((revision) => [revision.id, revision.parent_revision_id]));
  const depth = new Map<string, number>();
  const depthOf = (start: string): number => {
    const path: string[] = [];
    let current: string | null | undefined = start;
    let base = -1;
    while (current !== null && current !== undefined && parentOf.has(current)) {
      const known = depth.get(current);
      if (known !== undefined) {
        base = known;
        break;
      }
      path.push(current);
      current = parentOf.get(current);
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      base += 1;
      depth.set(path[index]!, base);
    }
    return depth.get(start)!;
  };
  const groups = new Map<number, string[]>();
  for (const revision of revisions) {
    const level = depthOf(revision.id);
    const group = groups.get(level);
    if (group) {
      group.push(revision.id);
    } else {
      groups.set(level, [revision.id]);
    }
  }
  return [...groups.entries()].sort(([a], [b]) => b - a).map(([, ids]) => ids);
};
