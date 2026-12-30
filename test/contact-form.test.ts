// The contact editor's field templates, rendered the way the CMS does it:
// Liquid with every output escaped.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Liquid } from 'liquidjs';
import { describe, expect, it } from 'vitest';
import manifest from '../src/manifest.json';

const engine = new Liquid({ outputEscape: 'escape' });

async function render(template: string, name: string, value = ''): Promise<string> {
  const source = await readFile(fileURLToPath(new URL(`../views/snippets/pagefield/contacts/${template}.liquid`, import.meta.url).href), 'utf8');
  return engine.parseAndRender(source, { field: { id: `field_${name}`, inputName: `@${name}`, name, label: name, value, placeholder: '' } });
}

/** [value, label, selected] for each option. */
function options(html: string): Array<[string, string, boolean]> {
  return [...html.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)].map(([, value, selected, label]) => [value, label, !!selected]);
}
const selected = (html: string) => options(html).filter(([, , isSelected]) => isSelected);

describe('contact editor fields', () => {
  it('has a template for every field type the contact blueprint names', async () => {
    const types = [...new Set(JSON.stringify(manifest.contentTypes.blueprint.contact).match(/contacts\/[a-z-]+/g))];
    expect(types.sort()).toEqual(['contacts/birthday', 'contacts/choice', 'contacts/primary-email', 'contacts/suggest']);
    for (const type of types) expect(await render(type.split('/')[1], 'x')).toContain('name="@x"');
  });

  it('offers the legacy choices', async () => {
    expect(options(await render('choice', 'gender')).map(([value]) => value)).toEqual(['', 'm', 'f']);
    expect(options(await render('choice', 'prefix')).map(([, label]) => label)).toEqual(['Please select', 'Dr.', 'Hon.', 'Miss.', 'Mr.', 'Mrs.', 'Ms.', 'Prof.']);
    expect(options(await render('choice', 'type')).map(([value]) => value)).toEqual(['', 'wechat', 'instagram', 'facebook', 'twitter', 'linkedin', 'weibo', 'red', 'line']);
    const nationalities = options(await render('choice', 'nationality')).map(([value]) => value);
    expect(nationalities).toHaveLength(224);
    expect(nationalities.slice(0, 4)).toEqual(['', 'Chinese', 'Singaporean', 'Thai']);
  });

  it('selects a stored value written differently without changing it', async () => {
    expect(selected(await render('choice', 'prefix', 'Mr.'))).toEqual([['Mr.', 'Mr.', true]]);
    expect(selected(await render('choice', 'gender', 'M'))).toEqual([['M', 'M', true]]);
    expect(options(await render('choice', 'gender', 'M'))).toHaveLength(3);
  });

  it('keeps a stored value that is not in the list', async () => {
    const html = await render('choice', 'prefix', 'Sir "X" <b>');
    expect(html).toContain('<option value="Sir &#34;X&#34; &lt;b&gt;" selected>');
    expect(options(await render('choice', 'prefix'))).toHaveLength(8);
    expect(selected(await render('primary-email', 'primary_email', 'old@example.com'))).toEqual([['old@example.com', 'old@example.com', true]]);
  });

  it('suggests values without limiting what can be typed', async () => {
    const suffix = await render('suggest', 'suffix', 'OBE');
    expect(suffix).toContain('value="OBE"');
    expect(suffix).toContain('list="field_suffix_list"');
    expect(suffix).toContain('<option value="BBS, JP">');
    expect(await render('suggest', 'region')).toContain('<option value="HK">');
    expect(await render('suggest', 'source')).toContain('data-suggest="source"');
    expect(suffix).not.toContain('data-suggest');
  });

  it('uses a date picker for a birthday only when it can show the stored value', async () => {
    expect(await render('birthday', 'birthday')).toContain('type="date"');
    expect(await render('birthday', 'birthday', '1815-12-10')).toContain('type="date"');
    for (const value of ['12-10', '10/12/1815', '29221']) {
      const html = await render('birthday', 'birthday', value);
      expect(html).toContain('type="text"');
      expect(html).toContain(`value="${value}"`);
    }
  });
});
