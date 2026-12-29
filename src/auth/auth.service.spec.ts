import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { User } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { AuthService } from './auth.service.js';

function makeUser(role?: string): User {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00.000Z',
    email: 'user@sketchoo.id',
    app_metadata: role ? { role } : {},
    user_metadata: { name: 'Tester' },
  } as unknown as User;
}

describe('AuthService.assertPortalAccess', () => {
  const service = new AuthService(new ConfigService());

  it('allows learner account on mobile portal and rejects on web portal', () => {
    const learner = makeUser();
    expect(() => service.assertPortalAccess(learner, 'mobile')).not.toThrow();
    expect(() => service.assertPortalAccess(learner, 'web')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(learner, 'admin')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(learner, 'superadmin')).toThrow(
      ForbiddenException,
    );
  });

  it('allows admin account on web/admin portal and rejects on mobile/superadmin', () => {
    const admin = makeUser('admin');
    expect(() => service.assertPortalAccess(admin, 'web')).not.toThrow();
    expect(() => service.assertPortalAccess(admin, 'admin')).not.toThrow();
    expect(() => service.assertPortalAccess(admin, 'mobile')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(admin, 'superadmin')).toThrow(
      ForbiddenException,
    );
  });

  it('allows superadmin account on web/superadmin portal and rejects on mobile/admin', () => {
    const superadmin = makeUser('superadmin');
    expect(() => service.assertPortalAccess(superadmin, 'web')).not.toThrow();
    expect(() =>
      service.assertPortalAccess(superadmin, 'superadmin'),
    ).not.toThrow();
    expect(() => service.assertPortalAccess(superadmin, 'mobile')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(superadmin, 'admin')).toThrow(
      ForbiddenException,
    );
  });

  it('normalizes role in toPublicUser', () => {
    expect(service.toPublicUser(makeUser()).role).toBe('user');
    expect(service.toPublicUser(makeUser('ADMIN')).role).toBe('admin');
    expect(service.toPublicUser(makeUser('superadmin')).role).toBe(
      'superadmin',
    );
  });
});
