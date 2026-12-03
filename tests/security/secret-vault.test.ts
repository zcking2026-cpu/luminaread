import { describe, it, expect, beforeEach } from 'vitest';
import {
  getLatestSecretRevision,
  getSecretRevision,
  maskApiKeyHint,
  migrateLegacySecretsStage,
  pruneSecretRevisions,
  resetSecretVaultForTest,
  stageSecretRevision,
  verifyAndReadSecret,
} from '../../src/storage/secret-vault';

describe('secret-vault (two-revision staged IndexedDB vault)', () => {
  beforeEach(async () => {
    await resetSecretVaultForTest();
  });

  it('masks API key hints safely without leaking short keys', () => {
    expect(maskApiKeyHint('')).toBe('');
    expect(maskApiKeyHint('   ')).toBe('');
    expect(maskApiKeyHint('abc')).toBe('••••');
    expect(maskApiKeyHint('1234567')).toBe('••••');
    expect(maskApiKeyHint('12345678')).toBe('••••5678');
    expect(maskApiKeyHint('  sk-proj-secret-9876  ')).toBe('••••9876');
  });

  it('preserves committed revision 1 when a crash occurs after staging revision 2', async () => {
    const rev1 = await stageSecretRevision({
      slot: 'primary',
      revision: 1,
      mode: 'present',
      apiKey: 'sk-committed-key-1111',
      boundOrigin: 'https://api.openai.com',
      now: 1_000,
    });
    expect(rev1.id).toBe('slot:primary:rev:1');

    // Stage revision 2 for a different provider, then simulate crash BEFORE PublicSettings commits rev 2.
    const rev2 = await stageSecretRevision({
      slot: 'primary',
      revision: 2,
      mode: 'present',
      apiKey: 'sk-staged-key-2222',
      boundOrigin: 'https://api.anthropic.com',
      now: 2_000,
    });
    expect(rev2.id).toBe('slot:primary:rev:2');

    // Committed PublicSettings still points to revision 1 -> rev 1 must remain completely intact!
    const committedCheck = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 1,
      expectedOrigin: 'https://api.openai.com',
    });
    expect(committedCheck).toEqual({
      ok: true,
      apiKey: 'sk-committed-key-1111',
      hasApiKey: true,
    });

    // Latest staged revision is visible for next-revision calculation
    const latest = await getLatestSecretRevision('primary');
    expect(latest?.revision).toBe(2);
    expect(latest?.boundOrigin).toBe('https://api.anthropic.com');
  });

  it('prunes old revisions after commit without affecting other slots', async () => {
    await stageSecretRevision({
      slot: 'primary',
      revision: 1,
      mode: 'present',
      apiKey: 'sk-primary-old',
      boundOrigin: 'https://api.openai.com',
    });
    await stageSecretRevision({
      slot: 'primary',
      revision: 2,
      mode: 'present',
      apiKey: 'sk-primary-new',
      boundOrigin: 'https://api.openai.com',
    });
    await stageSecretRevision({
      slot: 'fast',
      revision: 1,
      mode: 'present',
      apiKey: 'sk-fast-keep',
      boundOrigin: 'https://api.deepseek.com',
    });

    await pruneSecretRevisions('primary', 2);

    expect(await getSecretRevision('primary', 1)).toBeNull();
    expect((await getSecretRevision('primary', 2))?.apiKey).toBe('sk-primary-new');
    expect((await getSecretRevision('fast', 1))?.apiKey).toBe('sk-fast-keep');
  });

  it('never resurrects a cleared secret tombstone when legacy migration re-runs', async () => {
    const firstMigration = await migrateLegacySecretsStage([
      {
        slot: 'primary',
        apiKey: 'sk-legacy-v1-key',
        boundOrigin: 'https://api.openai.com',
      },
      {
        slot: 'fast',
        apiKey: '',
        boundOrigin: 'https://api.deepseek.com',
      },
    ]);
    expect(firstMigration).toEqual({ primaryRevision: 1, fastRevision: 1 });

    const migratedPrimary = await getSecretRevision('primary', 1);
    expect(migratedPrimary?.migratedFromV1).toBe(true);
    expect(migratedPrimary?.mode).toBe('present');
    expect(migratedPrimary?.apiKey).toBe('sk-legacy-v1-key');

    const migratedFast = await getSecretRevision('fast', 1);
    expect(migratedFast?.migratedFromV1).toBe(true);
    expect(migratedFast?.mode).toBe('cleared');
    expect(migratedFast?.apiKey).toBe('');

    // User explicitly clears primary API key (stages rev 2 tombstone and prunes rev 1)
    await stageSecretRevision({
      slot: 'primary',
      revision: 2,
      mode: 'cleared',
      apiKey: 'should-be-erased',
      boundOrigin: 'https://api.openai.com',
    });
    await pruneSecretRevisions('primary', 2);

    // Re-running legacy migration with stale v1 plaintext MUST keep tombstone rev 2 intact
    const secondMigration = await migrateLegacySecretsStage([
      {
        slot: 'primary',
        apiKey: 'sk-legacy-v1-key',
        boundOrigin: 'https://api.openai.com',
      },
      {
        slot: 'fast',
        apiKey: 'sk-legacy-fast-should-not-overwrite',
        boundOrigin: 'https://api.deepseek.com',
      },
    ]);
    expect(secondMigration).toEqual({ primaryRevision: 2, fastRevision: 1 });

    const verifiedPrimary = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 2,
      expectedOrigin: 'https://api.openai.com',
    });
    expect(verifiedPrimary).toEqual({ ok: true, apiKey: '', hasApiKey: false });

    const verifiedFast = await verifyAndReadSecret({
      slot: 'fast',
      expectedRevision: 1,
      expectedOrigin: 'https://api.deepseek.com',
    });
    expect(verifiedFast).toEqual({ ok: true, apiKey: '', hasApiKey: false });
  });

  it('rejects boundOrigin mismatch and missing revisions with CREDENTIAL_MISMATCH', async () => {
    await stageSecretRevision({
      slot: 'primary',
      revision: 1,
      mode: 'present',
      apiKey: 'sk-openai-secret-1234',
      boundOrigin: 'https://api.openai.com',
    });

    const wrongOrigin = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 1,
      expectedOrigin: 'https://evil.example.com',
    });
    expect(wrongOrigin.ok).toBe(false);
    if (!wrongOrigin.ok) {
      expect(wrongOrigin.code).toBe('CREDENTIAL_MISMATCH');
    }

    const emptyOrigin = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 1,
      expectedOrigin: '',
    });
    expect(emptyOrigin.ok).toBe(false);
    if (!emptyOrigin.ok) {
      expect(emptyOrigin.code).toBe('CREDENTIAL_MISMATCH');
    }

    const missingRevision = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 99,
      expectedOrigin: 'https://api.openai.com',
    });
    expect(missingRevision.ok).toBe(false);
    if (!missingRevision.ok) {
      expect(missingRevision.code).toBe('CREDENTIAL_MISMATCH');
    }
  });

  it('supports legitimate keyless local providers (revision 0 or cleared mode)', async () => {
    const revZeroAllowed = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 0,
      expectedOrigin: 'http://127.0.0.1:11434',
    });
    expect(revZeroAllowed).toEqual({ ok: true, apiKey: '', hasApiKey: false });

    const revZeroDisallowed = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 0,
      expectedOrigin: 'https://api.openai.com',
      allowKeyless: false,
    });
    expect(revZeroDisallowed.ok).toBe(false);
    if (!revZeroDisallowed.ok) {
      expect(revZeroDisallowed.code).toBe('CREDENTIAL_MISMATCH');
    }

    await stageSecretRevision({
      slot: 'primary',
      revision: 1,
      mode: 'cleared',
      apiKey: '',
      boundOrigin: 'http://127.0.0.1:11434',
    });

    const clearedRead = await verifyAndReadSecret({
      slot: 'primary',
      expectedRevision: 1,
      expectedOrigin: 'http://127.0.0.1:11434',
    });
    expect(clearedRead).toEqual({ ok: true, apiKey: '', hasApiKey: false });
  });

  it('rejects invalid revision numbers on write and prune', async () => {
    await expect(
      stageSecretRevision({
        slot: 'primary',
        revision: 0,
        mode: 'present',
        apiKey: 'sk-test',
        boundOrigin: 'https://api.openai.com',
      }),
    ).rejects.toThrow();

    await expect(pruneSecretRevisions('primary', -1)).rejects.toThrow();
  });
});
