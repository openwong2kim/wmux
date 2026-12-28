import fs from 'node:fs';

/** A file that atomicWriteJSONSync writes. A crash between its two renames
 *  leaves only the `.bak`, the file as it was before that write: that one is
 *  read. Throws ENOENT when neither is there. */
export function readOrBak(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return fs.readFileSync(`${file}.bak`, 'utf8');
  }
}
