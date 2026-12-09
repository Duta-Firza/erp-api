import { describe, expect, it } from 'vitest';
import { renderEmail } from '../email/email-renderer';
import { formatDate, formatDateRange, notificationUrl } from './notification-links';

describe('notification links (PLT-04)', () => {
  it('prefixes company paths with the lower-case code', () => {
    expect(notificationUrl({ code: 'DF18' }, 'approvals/abc')).toBe('/df18/approvals/abc');
    expect(notificationUrl({ code: 'DF' }, '')).toBe('/df');
    expect(notificationUrl(null, '/account/notifications')).toBe('/account/notifications');
  });

  it('formats date ranges in both languages', () => {
    expect(formatDateRange('2026-12-10', '2026-12-12', 'id')).toBe('10–12 Des 2026');
    expect(formatDateRange('2026-12-28', '2027-01-02', 'en')).toBe('28 Dec 2026 – 2 Jan 2027');
    expect(formatDateRange('2026-11-28', '2026-12-02', 'id')).toBe('28 Nov – 2 Des 2026');
    expect(formatDate('2026-08-17', 'id')).toBe('17 Agu 2026');
  });
});

describe('the notification email template', () => {
  const context = {
    appOrigin: 'https://erp.example.com',
    groupName: 'Duta Firza Group',
    logoCid: null,
  };

  it('renders the title, text and an absolute button in Indonesian and English', () => {
    const data = {
      title: 'Perlu persetujuanmu',
      body: 'Budi Santoso mengajukan cuti dan menunggu persetujuanmu.',
      path: '/df/approvals/1',
    };
    const id = renderEmail('notification', data, { ...context, locale: 'id' });
    expect(id.subject).toBe('Perlu persetujuanmu');
    expect(id.text).toContain('Buka di BILO:\nhttps://erp.example.com/df/approvals/1');
    expect(id.text).toContain('Kamu bisa mengubahnya di Akun saya → Pengaturan notifikasi.');
    const en = renderEmail('notification', data, { ...context, locale: 'en' });
    expect(en.text).toContain('Open in BILO:\nhttps://erp.example.com/df/approvals/1');
    expect(en.text).toContain('My account → Notification settings');
  });
});
