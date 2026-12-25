import { describe, expect, it } from 'vitest';
import { attachedFilesNote, splitAttachedFiles } from '../transcript/chatAttachments';

describe('the note naming a message\'s files', () => {
  it('is taken off a message again, whatever is in the names', () => {
    for (const files of [['/a/b.pdf'], ['/a/it\'s "q" \\ x.txt', 'C:\\a b\\보고서(최종).pdf']]) {
      expect(splitAttachedFiles(`Read\n\nthis\n\n${attachedFilesNote(files)}`)).toEqual({ text: 'Read\n\nthis', files });
      expect(splitAttachedFiles(attachedFilesNote(files))).toEqual({ text: '', files });
    }
  });

  it('leaves every other message as it is', () => {
    for (const text of ['Read this', 'Attached file (JSON-quoted path):', `${attachedFilesNote(['/a'])}\nmore`, 'x\n\nAttached file (JSON-quoted path):\n"\\x"']) {
      expect(splitAttachedFiles(text)).toEqual({ text, files: [] });
    }
  });
});
