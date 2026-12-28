import { describe, expect, it } from 'vitest';
import { asWritten, inOrderWritten } from './text-chunks.js';

const body = 'we are out of these\nMBH-M12-20-A2  x 50 pcs\nM5 x 12 hex bolt\t1 box\n7/16 lag screw  x 1 pc\n';
const lines = (...texts: string[]) => texts.map((rawText, i) => ({ rawText, lineNo: i + 1 }));
const sorted = (...texts: string[]) => inOrderWritten(body, lines(...texts)).map((l) => l.rawText);

describe('inOrderWritten', () => {
  it('puts the lines the way the buyer wrote them', () => {
    expect(sorted('M5 x 12 hex bolt 1 box', '7/16 lag screw x 1 pc', 'MBH-M12-20-A2 x 50 pcs')).toEqual([
      'MBH-M12-20-A2 x 50 pcs', 'M5 x 12 hex bolt 1 box', '7/16 lag screw x 1 pc',
    ]);
  });

  it('changes nothing when a line is not in the text word for word', () => {
    const given = ['7/16 lag screw x 1 pc', 'M5 bolt, 12 long', 'MBH-M12-20-A2 x 50 pcs'];
    expect(sorted(...given)).toEqual(given);
    expect(sorted('7/16 lag screw x 1 pc', '', 'MBH-M12-20-A2 x 50 pcs')[0]).toBe('7/16 lag screw x 1 pc');
  });

  it('keeps every line, also one the buyer wrote twice', () => {
    expect(inOrderWritten('b\na\na', lines('a', 'a', 'b')).map((l) => l.lineNo)).toEqual([3, 1, 2]);
  });

  it('does not take the start or the end of a longer line for a short one', () => {
    const written = ['5 ea 3/4" emt coupling die cast', '6 ea 3" pvc conduit', '25 ea 14 awg wire', '5 ea 14 awg wire', '5 ea 3/4" emt coupling', '5 ea 3/4" emt coupling die cast'];
    const read = lines(...[...written].reverse());
    expect(inOrderWritten(written.join('\n'), read).map((l) => l.rawText)).toEqual(written);
  });

  it('keeps two items of one written line together', () => {
    expect(inOrderWritten('c\na and b\nd', lines('d', 'a and b', 'a and b', 'c')).map((l) => l.lineNo)).toEqual([4, 2, 3, 1]);
  });
});

describe('asWritten', () => {
  it('drops the backslash a model leaves in front of an inch mark, and no other', () => {
    const line = { rawText: '3\\" x 2-3/4\\" nipple', descriptionRaw: null, partNumberRaw: 'A\\B-1', attributes: { diameter: '3\\"', length: 2 } };
    expect(asWritten(line)).toEqual({ rawText: '3" x 2-3/4" nipple', descriptionRaw: null, partNumberRaw: 'A\\B-1', attributes: { diameter: '3"', length: 2 } });
  });
});
