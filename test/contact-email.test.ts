import { contactEmails } from '../src/cms';
import { setPrimaryEmail } from '../src/contacts';
import { setEmailStatus } from '../src/email-quality';
import { qualityEmail } from '../src/email-quality-records';
import { contactTier } from '../src/reports';
import { describe, it, expect } from 'vitest';
import { contactEmailOptions, primaryEdmEmail, assistantCcEmails } from '../src/contact-email';

const lect = {
  primary_email: ' WORK@EXAMPLE.COM ',
  email: [{ email: 'personal@example.com' }],
  position: [{ email: 'work@example.com', general_email: 'general@example.com', organization_name: { en: 'Company' } }],
  assistant: [{ email: 'pa@example.com' }, { email: 'PA@EXAMPLE.COM' }, { email: 'work@example.com' }],
  spouse: [{ email: 'spouse@example.com' }],
};
describe('eDM contact recipient rules', () => {
  it('uses a selected eligible email case-insensitively, with deduplicated options and no spouse', () => {
    expect(primaryEdmEmail(lect)).toBe('work@example.com');
    expect(contactEmailOptions(lect).map(option => option.email)).toEqual(['personal@example.com', 'work@example.com', 'general@example.com', 'pa@example.com']);
    expect(assistantCcEmails(lect)).toEqual(['pa@example.com']);
  });
  it('falls back after an address is removed and supports assistant-only contacts', () => {
    expect(primaryEdmEmail({ ...lect, primary_email: 'gone@example.com' })).toBe('personal@example.com');
    expect(primaryEdmEmail({ ...lect, primary_email: 'spouse@example.com' })).toBe('personal@example.com');
    const assistants = { assistant: [{ email: 'pa@example.com' }, { email: 'second@example.com' }] };
    expect(primaryEdmEmail(assistants)).toBe('pa@example.com');
    expect(assistantCcEmails(assistants)).toEqual(['second@example.com']);
    expect(primaryEdmEmail({})).toBe('');
  });
});

describe('withheld contact addresses', () => {
  const hidden = {
    primary_email: '***', email: [{ email: ' *** ' }], position: [{ email: '***', general_email: '***' }],
    assistant: [{ email: 'p***@e***.test' }], spouse: [{ email: '***' }],
  };
  it('excludes masks from recipient, quality, duplicate and report inputs', () => {
    expect(contactEmailOptions(hidden)).toEqual([]);
    expect(primaryEdmEmail(hidden)).toBe('');
    expect(assistantCcEmails(hidden)).toEqual([]);
    expect(contactEmails(hidden)).toEqual([]);
    expect(qualityEmail('p***@e***.test')).toBe('');
    // The CMS leaves an empty field empty, so a mask still counts as a way to reach someone.
    expect(contactTier(hidden)).toBe(3);
    expect(primaryEdmEmail({ ...lect, primary_email: '***' })).toBe('');
    expect(contactEmails({ ...hidden, email: [{ email: 'usable@example.com' }] })).toEqual(['usable@example.com']);
  });
  it('rejects a masked choice, clearing a hidden primary, and a masked status without writing', async () => {
    const cms = { get: async () => ({ page_type: 'contact', lect: hidden }) } as never;
    const post = (fields: Record<string,string>) => new Request('https://fixture.invalid', { method: 'POST', body: new URLSearchParams(fields) });
    expect((await setPrimaryEmail(post({ primary_email: '***' }), cms, 711)).status).toBe(400);
    expect((await setPrimaryEmail(post({ primary_email: '' }), cms, 711)).status).toBe(403);
    expect((await setEmailStatus(post({ contact_id: '711', status: 'verified', email: '***' }), cms, {})).status).toBe(400);
  });
});
