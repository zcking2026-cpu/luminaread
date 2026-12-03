import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from 'idb';

export const SECRET_VAULT_DB_NAME = 'luminaread-secrets-db';
export const SECRET_VAULT_DB_VERSION = 1;
export const SECRET_VAULT_STORE_NAME = 'providerSecrets';
export const SECRET_VAULT_OPEN_TIMEOUT_MS = 5000;

export type SecretSlot = 'primary' | 'fast';
export type SecretMode = 'present' | 'cleared';

export interface StoredSecretRevision {
  id: string;
  slot: SecretSlot;
  revision: number;
  mode: SecretMode;
  apiKey: string;
  boundOrigin: string;
  updatedAt: number;
  migratedFromV1?: boolean;
}

export interface StageSecretRevisionParams {
  slot: SecretSlot;
  revision: number;
  mode: SecretMode;
  apiKey: string;
  boundOrigin: string;
  migratedFromV1?: boolean;
  now?: number;
}

export interface LegacySecretMigrationEntry {
  slot: SecretSlot;
  apiKey: string;
  boundOrigin: string;
}

export interface VerifyAndReadSecretParams {
  slot: SecretSlot;
  expectedRevision: number;
  expectedOrigin: string;
  allowKeyless?: boolean;
}

export type VerifyAndReadSecretResult =
  | { ok: true; apiKey: string; hasApiKey: boolean }
  | { ok: false; code: 'CREDENTIAL_MISMATCH'; error: string };

interface SecretVaultSchema extends DBSchema {
  providerSecrets: {
    key: string;
    value: StoredSecretRevision;
    indexes: {
      'by-slot': SecretSlot;
    };
  };
}

let vaultDbPromise: Promise<IDBPDatabase<SecretVaultSchema>> | null = null;

function makeSecretRevisionId(slot: SecretSlot, revision: number): string {
  return `slot:${slot}:rev:${revision}`;
}

function getSecretVaultDb(options?: {
  openTimeoutMs?: number;
}): Promise<IDBPDatabase<SecretVaultSchema>> {
  if (vaultDbPromise) {
    return vaultDbPromise;
  }

  const timeoutMs = Math.max(0, options?.openTimeoutMs ?? SECRET_VAULT_OPEN_TIMEOUT_MS);
  let resolvedDb: IDBPDatabase<SecretVaultSchema> | null = null;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const currentPromise: Promise<IDBPDatabase<SecretVaultSchema>> = new Promise((resolve, reject) => {
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const rawOpenPromise = openDB<SecretVaultSchema>(
      SECRET_VAULT_DB_NAME,
      SECRET_VAULT_DB_VERSION,
      {
        upgrade(db) {
          if (!db.objectStoreNames.contains(SECRET_VAULT_STORE_NAME)) {
            const store = db.createObjectStore(SECRET_VAULT_STORE_NAME, { keyPath: 'id' });
            store.createIndex('by-slot', 'slot');
          }
        },
        blocking(_currentVersion, _blockedVersion, event) {
          if (resolvedDb) {
            try {
              resolvedDb.close();
            } catch {
              // ignore close error on already closing handle
            }
            resolvedDb = null;
          } else if (event.target && typeof (event.target as IDBDatabase).close === 'function') {
            try {
              (event.target as IDBDatabase).close();
            } catch {
              // ignore
            }
          }
          if (vaultDbPromise === currentPromise) {
            vaultDbPromise = null;
          }
        },
        blocked() {
          // Handled by bounded timeout below
        },
        terminated() {
          resolvedDb = null;
          if (vaultDbPromise === currentPromise) {
            vaultDbPromise = null;
          }
        },
      },
    );

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (vaultDbPromise === currentPromise) {
        vaultDbPromise = null;
      }
      reject(new Error('密钥库打开超时，请重试。'));
    }, timeoutMs);

    rawOpenPromise.then(
      (db) => {
        clearTimer();
        if (settled) {
          try {
            db.close();
          } catch {
            // ignore
          }
          return;
        }
        settled = true;
        resolvedDb = db;
        resolve(db);
      },
      (err) => {
        clearTimer();
        if (settled) return;
        settled = true;
        if (vaultDbPromise === currentPromise) {
          vaultDbPromise = null;
        }
        reject(err);
      },
    );
  });

  vaultDbPromise = currentPromise;
  return currentPromise;
}

export function maskApiKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length >= 8) {
    return `••••${trimmed.slice(-4)}`;
  }
  return '••••';
}

export async function stageSecretRevision(
  params: StageSecretRevisionParams,
): Promise<StoredSecretRevision> {
  if (!Number.isInteger(params.revision) || params.revision < 1) {
    throw new Error('Secret revision must be a positive integer.');
  }

  const record: StoredSecretRevision = {
    id: makeSecretRevisionId(params.slot, params.revision),
    slot: params.slot,
    revision: params.revision,
    mode: params.mode,
    apiKey: params.mode === 'cleared' ? '' : params.apiKey.trim(),
    boundOrigin: params.boundOrigin.trim(),
    updatedAt: params.now ?? Date.now(),
    ...(params.migratedFromV1 ? { migratedFromV1: true } : {}),
  };

  const db = await getSecretVaultDb();
  const tx = db.transaction(SECRET_VAULT_STORE_NAME, 'readwrite');
  await tx.store.put(record);
  await tx.done;

  return record;
}

export async function getSecretRevision(
  slot: SecretSlot,
  revision: number,
): Promise<StoredSecretRevision | null> {
  if (!Number.isInteger(revision) || revision < 1) {
    return null;
  }

  const db = await getSecretVaultDb();
  const record = await db.get(SECRET_VAULT_STORE_NAME, makeSecretRevisionId(slot, revision));
  return record ?? null;
}

export async function getLatestSecretRevision(
  slot: SecretSlot,
): Promise<StoredSecretRevision | null> {
  const db = await getSecretVaultDb();
  const records = await db.getAllFromIndex(SECRET_VAULT_STORE_NAME, 'by-slot', slot);
  if (records.length === 0) return null;

  let latest = records[0];
  for (let i = 1; i < records.length; i += 1) {
    if (records[i].revision > latest.revision) {
      latest = records[i];
    }
  }
  return latest;
}

export async function pruneSecretRevisions(slot: SecretSlot, keepRevision: number): Promise<void> {
  if (!Number.isInteger(keepRevision) || keepRevision < 0) {
    throw new Error('keepRevision must be a non-negative integer.');
  }

  const db = await getSecretVaultDb();
  const tx = db.transaction(SECRET_VAULT_STORE_NAME, 'readwrite');
  const records = await tx.store.index('by-slot').getAll(slot);
  for (const record of records) {
    if (record.revision !== keepRevision) {
      await tx.store.delete(record.id);
    }
  }
  await tx.done;
}

export async function migrateLegacySecretsStage(
  entries: Array<LegacySecretMigrationEntry>,
): Promise<{ primaryRevision: number; fastRevision: number }> {
  const entryBySlot = new Map<SecretSlot, LegacySecretMigrationEntry>();
  for (const entry of entries) {
    entryBySlot.set(entry.slot, entry);
  }

  const db = await getSecretVaultDb();
  const tx = db.transaction(SECRET_VAULT_STORE_NAME, 'readwrite');
  const slotIndex = tx.store.index('by-slot');
  const now = Date.now();

  const resolvedRevisions: Record<SecretSlot, number> = {
    primary: 0,
    fast: 0,
  };

  const slots: SecretSlot[] = ['primary', 'fast'];
  for (const slot of slots) {
    const existing = await slotIndex.getAll(slot);
    if (existing.length > 0) {
      let maxRev = existing[0].revision;
      for (let i = 1; i < existing.length; i += 1) {
        if (existing[i].revision > maxRev) {
          maxRev = existing[i].revision;
        }
      }
      resolvedRevisions[slot] = maxRev;
      continue;
    }

    const entry = entryBySlot.get(slot);
    if (!entry) {
      resolvedRevisions[slot] = 0;
      continue;
    }

    const trimmedKey = entry.apiKey.trim();
    const mode: SecretMode = trimmedKey ? 'present' : 'cleared';
    const record: StoredSecretRevision = {
      id: makeSecretRevisionId(slot, 1),
      slot,
      revision: 1,
      mode,
      apiKey: mode === 'present' ? trimmedKey : '',
      boundOrigin: entry.boundOrigin.trim(),
      updatedAt: now,
      migratedFromV1: true,
    };
    await tx.store.put(record);
    resolvedRevisions[slot] = 1;
  }

  await tx.done;

  return {
    primaryRevision: resolvedRevisions.primary,
    fastRevision: resolvedRevisions.fast,
  };
}

export async function verifyAndReadSecret(
  params: VerifyAndReadSecretParams,
): Promise<VerifyAndReadSecretResult> {
  if (!Number.isInteger(params.expectedRevision) || params.expectedRevision < 0) {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: 'API 密钥版本号无效，请在设置中重新保存。',
    };
  }

  if (params.expectedRevision === 0) {
    if (params.allowKeyless !== false) {
      return { ok: true, apiKey: '', hasApiKey: false };
    }
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '当前配置缺少有效 API 密钥，请在设置中重新填写。',
    };
  }

  const record = await getSecretRevision(params.slot, params.expectedRevision);
  if (!record) {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '未找到对应版本的 API 密钥记录，请在设置中重新保存。',
    };
  }

  if (record.mode === 'cleared') {
    return { ok: true, apiKey: '', hasApiKey: false };
  }

  const normalizedExpectedOrigin = params.expectedOrigin.trim();
  if (!normalizedExpectedOrigin || record.boundOrigin !== normalizedExpectedOrigin) {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '当前 API 地址与已保存密钥绑定的来源不一致，请在设置中重新确认并保存 API Key。',
    };
  }

  return {
    ok: true,
    apiKey: record.apiKey,
    hasApiKey: record.apiKey.length > 0,
  };
}

export async function resetSecretVaultForTest(): Promise<void> {
  if (vaultDbPromise) {
    const pending = vaultDbPromise;
    vaultDbPromise = null;
    try {
      const db = await pending;
      db.close();
    } catch {
      // Ignore failed or timed-out pending open during test reset
    }
  }
  await deleteDB(SECRET_VAULT_DB_NAME);
}
