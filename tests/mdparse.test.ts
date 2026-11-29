import { describe, expect, it } from 'vitest';
import { MDPARSE_JS } from '../src/mobile/mdparse.ts';

const lib = new Function(`${MDPARSE_JS}; return { mdBlocks, mdInline };`)() as {
  mdBlocks: (s: string) => any[];
  mdInline: (s: string) => any[];
};

describe('mdBlocks', () => {
  it('splits paragraphs, keeping single line breaks inside one', () => {
    expect(lib.mdBlocks('one\ntwo\n\nthree')).toEqual([
      { t: 'p', text: 'one\ntwo' },
      { t: 'p', text: 'three' },
    ]);
  });

  it('parses a GFM table with header, alignment and escaped pipes', () => {
    const [t] = lib.mdBlocks('| A | B |\n|:--|--:|\n| `x|y` | 2 \\| 3 |');
    expect(t).toEqual({ t: 'table', head: ['A', 'B'], align: ['l', 'r'], rows: [['`x|y`', '2 | 3']] });
  });

  it('keeps a header-less run of rows as a table', () => {
    const [t] = lib.mdBlocks('| a | b |\n| c | d |');
    expect(t).toMatchObject({ t: 'table', head: null, rows: [['a', 'b'], ['c', 'd']] });
  });

  it('nests an indented list one level and keeps numbering', () => {
    const [l] = lib.mdBlocks('3. first\n   - sub a\n   - sub b\n4. second');
    expect(l.ordered).toBe(true);
    expect(l.start).toBe(3);
    expect(l.items[0].text).toBe('first');
    expect(l.items[0].sub.items.map((i: any) => i.text)).toEqual(['sub a', 'sub b']);
    expect(l.items[1].text).toBe('second');
  });

  it('holds a loose list (blank lines between items) together', () => {
    const b = lib.mdBlocks('- a\n\n- b\n\nafter');
    expect(b[0].items.map((i: any) => i.text)).toEqual(['a', 'b']);
    expect(b[1]).toEqual({ t: 'p', text: 'after' });
  });

  it('reads fences, headings, quotes and rules', () => {
    const b = lib.mdBlocks('## Title\n```ts\nconst a = 1;\n```\n> quoted\n\n---\nend');
    expect(b.map((x: any) => x.t)).toEqual(['h', 'pre', 'quote', 'hr', 'p']);
    expect(b[0]).toEqual({ t: 'h', level: 2, text: 'Title' });
    expect(b[1].text).toBe('const a = 1;');
    expect(b[2].blocks).toEqual([{ t: 'p', text: 'quoted' }]);
  });

  it('does not turn a setext-style underline after text into a rule', () => {
    expect(lib.mdBlocks('text\n---')[0].t).toBe('p');
  });
});

describe('mdInline', () => {
  it('marks code, links, bold and italic, leaving bare URLs as text', () => {
    expect(lib.mdInline('Run `yarn **x**` then **done**, see [PR](https://x.test/1) or https://y.test *now*')).toEqual([
      { t: 'text', v: 'Run ' },
      { t: 'code', v: 'yarn **x**' },
      { t: 'text', v: ' then ' },
      { t: 'b', v: 'done' },
      { t: 'text', v: ', see ' },
      { t: 'a', v: 'PR', href: 'https://x.test/1' },
      { t: 'text', v: ' or https://y.test ' },
      { t: 'i', v: 'now' },
    ]);
  });

  it('leaves arithmetic and snake_case alone', () => {
    expect(lib.mdInline('2 * 3 * 4 and some_var_name')).toEqual([{ t: 'text', v: '2 * 3 * 4 and some_var_name' }]);
  });
});
