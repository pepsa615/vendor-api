import { describe, expect, it } from 'vitest';
import { assertCriticalEvidence } from './vendor-admin.controller.js';

const actor = (over: Record<string, unknown> = {}) =>
  ({
    actorId: 'admin-1',
    permissions: [],
    mfaVerified: true,
    ...over,
  }) as never;

describe('assertCriticalEvidence (super-admin settlement bypass)', () => {
  it('super bypass executes allowlisted settlement create/retry without approvalId', () => {
    for (const op of [
      'external-settlement-create',
      'external-settlement-retry',
    ]) {
      const body: Record<string, unknown> = {};
      expect(
        assertCriticalEvidence(
          actor({ dualControlBypass: 'admin.super' }),
          op,
          body,
        ),
      ).toEqual({
        approvalReference: 'super-admin-bypass:admin-1',
        dualControlBypass: 'admin.super',
      });
      expect(body.approvalReference).toBe('super-admin-bypass:admin-1');
    }
  });
  it('bypass on a non-allowlisted critical operation is 403', () => {
    expect(() =>
      assertCriticalEvidence(
        actor({ dualControlBypass: 'admin.super' }),
        'vendor-suspend',
        {},
      ),
    ).toThrowError(expect.objectContaining({ status: 403 }));
  });
  it('unsigned body bypass flag is 403', () => {
    expect(() =>
      assertCriticalEvidence(actor(), 'external-settlement-create', {
        dualControlBypass: 'admin.super',
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
  });
  it('no MFA is 403 even for super bypass; no evidence is 403', () => {
    expect(() =>
      assertCriticalEvidence(
        actor({ dualControlBypass: 'admin.super', mfaVerified: false }),
        'external-settlement-create',
        {},
      ),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() =>
      assertCriticalEvidence(actor(), 'external-settlement-create', {}),
    ).toThrowError(expect.objectContaining({ status: 403 }));
  });
  it('dual-control approvalId still works for any critical operation', () => {
    expect(
      assertCriticalEvidence(
        actor({ approvalId: 'appr-1' }),
        'vendor-suspend',
        {},
      ),
    ).toEqual({ approvalReference: 'appr-1' });
  });
});
