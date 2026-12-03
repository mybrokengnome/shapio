/**
 * Conflict and skip reasons of a pull's plan as plain sentences, like the import command's lines (the server's
 * codes stay in the plan the API returns). `detail: true`: the server's detail narrows the sentence down and is
 * added after it; otherwise the sentence already says all the detail would.
 */
type Sentence = { text: string; detail?: boolean };

const ENTRY_REASONS: Readonly<Record<string, Sentence>> = {
  homeElsewhere: {
    text: 'shared entries are published in their home workspace (pull this change set there; this workspace reads them from it)',
  },
  changedOnTarget: {
    text:
      'the published content here is not what the upstream had before this set (it changed here, or an ' +
      "earlier change set did not arrive); --overwrite replaces it with the upstream's",
  },
  missingOnTarget: {
    text: 'it was published on the upstream before this set and does not exist here (--overwrite creates it)',
  },
  otherWorkspace: { text: 'this ID is in use in another workspace' },
  otherModel: { text: 'the entry here belongs to another content type', detail: true },
  deletedOnTarget: {
    text:
      'the entry was deleted here and its ID cannot be used again; to bring it back, duplicate the entry on ' +
      'the upstream and pull a change set that publishes the copy',
  },
  missingTarget: { text: 'it links to something that does not exist here', detail: true },
  invalidOnTarget: { text: 'its content is not valid under the schema here', detail: true },
  uniqueTaken: { text: 'a unique value is already taken here', detail: true },
  localeMissing: { text: 'its locale does not exist here' },
  invalidItemIds: { text: 'its item IDs are not valid here', detail: true },
  pendingInOtherSet: { text: 'another change set creates this entry too', detail: true },
  staleOverwrite: {
    text: 'the overwrite chosen is out of date (this entry changed here since the dry run); run the dry run again',
  },
};

const DEFINITION_REASONS: Readonly<Record<string, Sentence>> = {
  definitionDiffers: { text: "it differs here (--use-upstream takes the upstream's version)" },
  staleOverwrite: {
    text: 'the --use-upstream choice is out of date (it changed here since the dry run); run the dry run again',
  },
  otherWorkspace: { text: 'this ID belongs to another workspace' },
  otherScope: { text: "it is shared with every workspace on one side and one workspace's own on the other" },
  invalid: { text: 'it would not be valid here' },
  changedOnBoth: { text: 'it changed upstream and here since the set was based on it' },
  deletedOnTarget: { text: 'it was deleted here' },
  existsOnTarget: { text: 'this instance already has a different definition with this ID' },
  changedOnTargetBeforeDelete: { text: 'the set deletes it, but it changed here since' },
  unchangedLocally: { text: 'the set does not change it' },
  alreadyApplied: { text: 'already the same here' },
  remoteOnly: { text: 'only here' },
  deletedLocallyWithoutPrune: { text: 'deleted upstream and kept here' },
  alreadyDeleted: { text: 'already deleted here' },
};

const MEDIA_REASONS: Readonly<Record<string, Sentence>> = {
  otherWorkspace: { text: 'this ID is in use in another workspace' },
  checksum: { text: 'this workspace has another file under this asset ID' },
  typeNotAllowed: { text: 'its file type is not allowed here', detail: true },
};

const sentenceOf = (
  sentences: Readonly<Record<string, Sentence>>,
  reason: string,
  detail: string | null | undefined,
) => {
  const sentence = sentences[reason];
  if (!sentence) {
    return detail ? `${reason}: ${detail}` : reason;
  }
  return sentence.detail && detail ? `${sentence.text} (${detail})` : sentence.text;
};

export const entryReasonText = (reason: string, detail?: string | null) =>
  sentenceOf(ENTRY_REASONS, reason, detail);

export const definitionReasonText = (reason: string, detail?: string | null) =>
  sentenceOf(DEFINITION_REASONS, reason, detail);

export const mediaReasonText = (reason: string, detail?: string | null) =>
  sentenceOf(MEDIA_REASONS, reason, detail);
