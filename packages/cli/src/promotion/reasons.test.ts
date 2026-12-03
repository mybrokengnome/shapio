import { describe, expect, it } from 'vitest';
import { definitionReasonText, entryReasonText, mediaReasonText } from './reasons.js';

describe('pull reason sentences', () => {
  it('says a shared entry is pulled in its home workspace, without repeating the detail', () => {
    expect(entryReasonText('homeElsewhere', 'Shared entries are edited in their home workspace')).toBe(
      'shared entries are published in their home workspace (pull this change set there; this workspace reads them from it)',
    );
  });

  it('adds a detail that narrows the reason down', () => {
    expect(entryReasonText('uniqueTaken', 'field f1')).toBe(
      'a unique value is already taken here (field f1)',
    );
    expect(mediaReasonText('typeNotAllowed', 'image/svg+xml is not in MEDIA_ALLOWED_TYPES here')).toBe(
      'its file type is not allowed here (image/svg+xml is not in MEDIA_ALLOWED_TYPES here)',
    );
    expect(definitionReasonText('definitionDiffers')).toBe(
      "it differs here (--use-upstream takes the upstream's version)",
    );
  });

  it('keeps a reason it does not know, with its detail', () => {
    expect(entryReasonText('somethingNew', 'more')).toBe('somethingNew: more');
    expect(entryReasonText('somethingNew')).toBe('somethingNew');
  });
});
