import { describe, expect as vexpect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { createClassMatcher } from '@e2e-dev/dom/testing';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { createScreenFixture } from '../helpers/screen-fixture.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

describe('toHaveValue', () => {
  const textarea: SemanticNode = { ref: { id: 'node-1', revision: '' }, role: 'textbox', value: 'line1\n\nline2  ' };

  it('prints the raw value it compared when it fails', async () => {
    const locator = (await createScreenFixture([textarea])).getByRole('textbox');
    await vexpect(expectFixture(locator).toHaveValue('line1 line2')).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: vexpect.stringContaining('observed: value "line1\\n\\nline2  "'),
    });
  });

  it.each(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox', 'option'])(
    'reads a %s the platform reports without a value as the empty string',
    async (role) => {
      const control: SemanticNode = { ref: { id: 'node-1', revision: '' }, role, testId: 'field' };
      const locator = (await createScreenFixture([control])).getByTestId('field');
      await expectFixture(locator).toHaveValue('');
      await vexpect(expectFixture(locator).toHaveValue('x')).rejects.toMatchObject({
        code: 'ASSERTION_FAILED',
        message: vexpect.stringContaining('observed: value ""'),
      });
    },
  );

  it('refuses a link, whose name and text are not a value', async () => {
    const link: SemanticNode = { ref: { id: 'node-1', revision: '' }, role: 'link', name: 'Docs', text: 'Docs' };
    const locator = (await createScreenFixture([link])).getByRole('link');
    await vexpect(expectFixture(locator).toHaveValue('Docs')).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: vexpect.stringContaining('observed: no value (not a form control)'),
    });
    await vexpect(expectFixture(locator).not.toHaveValue('')).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: vexpect.stringContaining('observed: no value (not a form control)'),
    });
  });

  it('refuses to judge a secure field, whose value is withheld', async () => {
    const secure: SemanticNode = {
      ref: { id: 'node-1', revision: '' },
      role: 'textbox',
      name: 'Password',
      states: { secure: true },
    };
    const locator = (await createScreenFixture([secure])).getByRole('textbox');
    const denied = {
      code: 'POLICY_DENIED',
      category: 'configuration',
      message: 'reading values from a secure field is denied: getByRole("textbox")',
    };
    await vexpect(expectFixture(locator).toHaveValue('')).rejects.toMatchObject(denied);
    await vexpect(expectFixture(locator).toContainText('')).rejects.toMatchObject(denied);
  });

  it('still reads a secure field for state and name matchers', async () => {
    const secure: SemanticNode = {
      ref: { id: 'node-1', revision: '' },
      role: 'textbox',
      name: 'Password',
      states: { secure: true, focused: true },
    };
    const locator = (await createScreenFixture([secure])).getByRole('textbox');
    await expectFixture(locator).toBeFocused();
    await expectFixture(locator).toHaveAccessibleName('Password');
  });

  it('leaves toHaveAccessibleName normalized like text', async () => {
    const button: SemanticNode = { ref: { id: 'node-1', revision: '' }, role: 'button', name: ' Save  now ' };
    const locator = (await createScreenFixture([button])).getByRole('button');
    await expectFixture(locator).toHaveAccessibleName('Save now');
    await vexpect(expectFixture(locator).toHaveAccessibleName('Save')).rejects.toMatchObject({
      message: vexpect.stringContaining('observed: name "Save now"'),
    });
  });

  it('normalizes Unicode NFC/NFD and NBSP in toHaveText, toContainText, and toHaveAccessibleName while keeping toHaveValue raw', async () => {
    const nfc = '누르기 속도, 손쉬운 사용';
    const nfd = nfc.normalize('NFD');
    const nameNfdNbsp = `Apple\u00A0${'계정'.normalize('NFD')}`;
    const valueNfd = '무제 7'.normalize('NFD');
    const field: SemanticNode = {
      ref: { id: 'node-1', revision: '' },
      role: 'textbox',
      name: nameNfdNbsp,
      text: nfd,
      value: valueNfd,
    };
    const locator = (await createScreenFixture([field])).getByRole('textbox', { name: 'Apple 계정' });
    await expectFixture(locator).toHaveText(nfc);
    await expectFixture(locator).toHaveText(/^누르기 속도/);
    await expectFixture(locator).toContainText('손쉬운 사용');
    await expectFixture(locator).toHaveAccessibleName('Apple 계정');
    await expectFixture(locator).toHaveAccessibleName(/^Apple 계정$/);
    await expectFixture(locator).toHaveValue(valueNfd);
    await vexpect(expectFixture(locator).toHaveValue('무제 7')).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
  });

  it('does not NFC-fold identifier-bearing DOM attributes or CSS classes', async () => {
    const link: SemanticNode = {
      ref: { id: 'link-1', revision: '' },
      role: 'link',
      name: 'Menu',
      attributes: { href: '/cafe\u0301', class: '  btn  cafe\u0301  ' },
    };
    const locator = (await createScreenFixture([link])).getByRole('link');
    await expectFixture(locator).toHaveAttribute('href', '/cafe\u0301');
    await vexpect(expectFixture(locator).toHaveAttribute('href', '/café')).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    await vexpect(expectFixture(locator).toHaveAttribute('href', /^\/café$/)).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });

    const classMatcher = createClassMatcher('btn café');
    vexpect(classMatcher.evaluate('  btn  cafe\u0301  ').matches).toBe(false);
    vexpect(classMatcher.evaluate('  btn  café  ').matches).toBe(true);
    vexpect(createClassMatcher(/^btn café$/).evaluate('btn cafe\u0301').matches).toBe(false);
    vexpect(createClassMatcher('btn cafe\u0301').evaluate('  btn  cafe\u0301  ').matches).toBe(true);
  });
});
