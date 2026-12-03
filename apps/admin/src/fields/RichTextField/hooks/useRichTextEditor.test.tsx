// @vitest-environment jsdom
import '@/test/dom';
import type { EditorContext } from '@shapio/editor-sdk';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { field, model } from '../../../../../../packages/schema/src/testing/fixtures';
import { createEntryFormStore, selectDirtyKeys } from '../../form/store';
import { toEditorField, toEditorModel } from '../../helpers/editorContext';
import { dirtyKeysOf } from '../../helpers/formValues';
import type { BuiltInEditorProps } from '../../types';
import { richTextExtensions } from '../extensions';
import { toRichTextValue, type ProseMirrorDoc } from '../richTextDocument';
import { useRichTextEditor } from './useRichTextEditor';

const owner = model({ fields: [field({ apiKey: 'body', label: 'Body', type: 'richtext' })] });
const definition = owner.fields[0]!;
// Built once, as the field memoizes them: new extensions would make a new editor.
const extensions = richTextExtensions();

/** As the server stores and returns it: `level` before `id`, and no `id` on a block without an anchor. */
const stored = () => ({
  format: 'shapio-richtext',
  version: 1,
  doc: {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2, id: 'intro' }, content: [{ type: 'text', text: 'Intro' }] },
      { type: 'paragraph', attrs: { id: 'first' }, content: [{ type: 'text', text: 'One' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Two' }] },
    ],
  },
});

const propsWith = (overrides: Partial<BuiltInEditorProps>): BuiltInEditorProps => ({
  inputId: 'field-body',
  labelId: 'field-body-label',
  describedBy: undefined,
  value: null,
  onChange: () => {},
  onBlur: () => {},
  validation: { errors: [], invalid: false },
  readOnly: false,
  disabled: false,
  field: toEditorField(definition),
  model: toEditorModel(owner),
  context: {} as EditorContext,
  definition,
  path: '/body',
  ...overrides,
});

const renderEditor = (props: BuiltInEditorProps) =>
  renderHook(
    (current: BuiltInEditorProps) =>
      useRichTextEditor({
        props: current,
        extensions,
        contentClasses: '',
        onLinkShortcut: () => {},
        refuseFileDrops: true,
      }),
    { initialProps: props },
  );

describe('useRichTextEditor with anchor ids', () => {
  it('opens a stored document with heading and paragraph ids without unsaved changes', () => {
    const store = createEntryFormStore({ body: stored() });
    const props = propsWith({
      value: store.getState().values.body,
      onChange: (value) => store.getState().setValue('body', value),
    });
    const { result, rerender } = renderEditor(props);
    expect(selectDirtyKeys(store.getState())).toEqual([]);
    // The server sends the same document back after a save (a new object).
    store.getState().load({ body: stored() });
    rerender({ ...props, value: store.getState().values.body });
    expect(selectDirtyKeys(store.getState())).toEqual([]);
    const doc = result.current.editor.getJSON();
    expect(doc.content?.[0]?.attrs).toMatchObject({ level: 2, id: 'intro' });
    expect(doc.content?.[1]?.attrs).toMatchObject({ id: 'first' });
  });

  it('holds what the editor would save as the stored value, so saving without edits sends no change', () => {
    const { result } = renderEditor(propsWith({ value: stored() }));
    const fromEditor = toRichTextValue(result.current.editor.getJSON() as ProseMirrorDoc);
    expect(fromEditor).toEqual(stored());
    expect(dirtyKeysOf({ body: fromEditor }, { body: stored() })).toEqual([]);
  });
});

describe('useRichTextEditor editable state', () => {
  it('reports no change on mount or when it turns read-only and back, so server issues survive', () => {
    const store = createEntryFormStore({ body: stored() });
    const onChange = vi.fn((value: unknown) => store.getState().setValue('body', value));
    const props = propsWith({ value: store.getState().values.body, onChange });
    const { result, rerender } = renderEditor(props);
    expect(onChange).not.toHaveBeenCalled();
    // A failed save: the field is disabled while it runs, then the server's issues arrive.
    rerender({ ...props, disabled: true });
    store.getState().setIssues([{ path: '/body', code: 'required', message: 'Body is required' }]);
    rerender({ ...props, disabled: false });
    expect(result.current.editor.isEditable).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(store.getState().issues).toHaveLength(1);
  });
});
