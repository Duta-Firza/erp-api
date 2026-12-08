import { describe, expect, it } from 'vitest';
import {
  createdValues,
  diffChanges,
  hasChanges,
  isSensitiveField,
  REDACTED,
  toJsonValue,
} from './audit-changes';

describe('diffChanges', () => {
  it('keeps only the fields that changed, with from and to', () => {
    const changes = diffChanges(
      { name: 'Duta Firza', timezone: 'Asia/Jakarta', locale: 'id' },
      { name: 'Duta Firza Group', timezone: 'Asia/Jakarta', locale: 'en' },
    );
    expect(changes).toEqual({
      locale: { from: 'id', to: 'en' },
      name: { from: 'Duta Firza', to: 'Duta Firza Group' },
    });
    expect(hasChanges(changes)).toBe(true);
  });

  it('returns no changes when nothing changed', () => {
    const changes = diffChanges({ a: 1, b: 'x' }, { a: 1, b: 'x' });
    expect(changes).toEqual({});
    expect(hasChanges(changes)).toBe(false);
  });

  it('skips fields that are not part of the update', () => {
    expect(diffChanges({ a: 1, b: 2 }, { b: 3 })).toEqual({ b: { from: 2, to: 3 } });
    expect(diffChanges({ a: 1, b: 2 }, { a: undefined, b: 2 })).toEqual({});
  });

  it('compares nested objects and arrays by value', () => {
    expect(
      diffChanges(
        { address: { city: 'Jakarta', zip: '10110' }, tags: ['a', 'b'] },
        { address: { zip: '10110', city: 'Jakarta' }, tags: ['a', 'b'] },
      ),
    ).toEqual({});
    expect(
      diffChanges(
        { tags: ['a', 'b'], nested: { x: [1] } },
        { tags: ['b', 'a'], nested: { x: [2] } },
      ),
    ).toEqual({
      nested: { from: { x: [1] }, to: { x: [2] } },
      tags: { from: ['a', 'b'], to: ['b', 'a'] },
    });
  });

  it('records null transitions', () => {
    expect(diffChanges({ phone: null }, { phone: '+628123456789' })).toEqual({
      phone: { from: null, to: '+628123456789' },
    });
    expect(
      diffChanges({ archivedAt: new Date('2026-12-01T00:00:00Z') }, { archivedAt: null }),
    ).toEqual({ archivedAt: { from: '2026-12-01T00:00:00.000Z', to: null } });
  });

  it('converts dates and ignores bookkeeping fields by default', () => {
    const changes = diffChanges(
      { lastLoginAt: new Date('2026-12-01T01:00:00Z'), updatedAt: new Date(1), updatedBy: 'a' },
      { lastLoginAt: new Date('2026-12-02T01:00:00Z'), updatedAt: new Date(2), updatedBy: 'b' },
    );
    expect(changes).toEqual({
      lastLoginAt: { from: '2026-12-01T01:00:00.000Z', to: '2026-12-02T01:00:00.000Z' },
    });
  });

  it('accepts a custom ignore list', () => {
    expect(diffChanges({ a: 1, updatedAt: 1 }, { a: 2, updatedAt: 2 }, { ignore: ['a'] })).toEqual({
      updatedAt: { from: 1, to: 2 },
    });
  });

  it('redacts sensitive fields that changed and never stores their values', () => {
    const changes = diffChanges(
      { passwordHash: '$argon2id$old', tokenHash: Buffer.from('old'), fullName: 'Ayu' },
      { passwordHash: '$argon2id$new', tokenHash: Buffer.from('new'), fullName: 'Ayu' },
    );
    expect(changes).toEqual({
      passwordHash: { from: REDACTED, to: REDACTED },
      tokenHash: { from: REDACTED, to: REDACTED },
    });
    expect(JSON.stringify(changes)).not.toMatch(/argon2id|old|new/);
  });

  it('leaves unchanged sensitive fields out entirely', () => {
    expect(diffChanges({ passwordHash: 'same' }, { passwordHash: 'same' })).toEqual({});
  });

  it('redacts sensitive keys inside nested values', () => {
    const changes = diffChanges(
      { settings: { smtp: { host: 'a', password: 'one' } } },
      { settings: { smtp: { host: 'b', password: 'two' } } },
    );
    expect(changes).toEqual({
      settings: {
        from: { smtp: { host: 'a', password: REDACTED } },
        to: { smtp: { host: 'b', password: REDACTED } },
      },
    });
  });
});

describe('createdValues', () => {
  it('keeps every defined value, redacting sensitive fields', () => {
    expect(
      createdValues({
        email: 'ayu@example.test',
        passwordHash: '$argon2id$secret',
        phone: null,
        avatarFileId: undefined,
        createdAt: new Date('2026-12-02T00:00:00Z'),
        updatedAt: new Date('2026-12-02T00:00:00Z'),
      }),
    ).toEqual({
      createdAt: '2026-12-02T00:00:00.000Z',
      email: 'ayu@example.test',
      passwordHash: REDACTED,
      phone: null,
    });
  });
});

describe('isSensitiveField', () => {
  it.each([
    'password',
    'password_hash',
    'passwordHash',
    'newPassword',
    'token',
    'token_hash',
    'tokenHash',
    'resetToken',
    'secret',
    'clientSecret',
    'totp_secret',
    'apiKey',
    'recoveryCode',
    'recoveryCodes',
    'otpauthUri',
    'qrCodeSvg',
    'secretEncrypted',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveField(key)).toBe(true);
  });

  it.each(['passwordChangedAt', 'email', 'fullName', 'sessionId', 'tokenExpiresAt', 'code'])(
    'keeps %s',
    (key) => {
      expect(isSensitiveField(key)).toBe(false);
    },
  );
});

describe('toJsonValue', () => {
  it('converts values to their stored JSON form', () => {
    expect(toJsonValue(10n)).toBe('10');
    expect(toJsonValue(Number.NaN)).toBeNull();
    expect(toJsonValue(new Uint8Array([1, 2]))).toBe(REDACTED);
    expect(toJsonValue({ a: undefined, b: [new Date(0)] })).toEqual({
      b: ['1970-01-01T00:00:00.000Z'],
    });
  });
});
