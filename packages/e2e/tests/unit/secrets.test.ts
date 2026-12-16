import { afterEach, describe, expect, it } from 'vitest';
import {
  credentials,
  holdSecretRegistry,
  isSecret,
  isSecretReference,
  lookupSecret,
  requireSecret,
  secrets,
  setSecretRegistry,
  withConfigSecretReferences,
  withSecretRegistry,
  type SecretRegistry,
} from '@e2e-dev/core/lib/secrets';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { ResolvedCredential, ResolvedSecret } from '@e2e-dev/core/lib/config/resolve';

const adminPassword: ResolvedSecret = {
  name: 'admin.password',
  purpose: 'password',
  value: 'super-secret-password',
};
const admin: ResolvedCredential = { name: 'admin', username: 'admin@example.com', password: adminPassword };
const viewerPassword: ResolvedSecret = {
  name: 'viewer.password',
  purpose: 'password',
  value: 'viewer-secret-password',
};
const viewer: ResolvedCredential = { name: 'viewer', username: 'viewer@example.com', password: viewerPassword };
const apiKey: ResolvedSecret = { name: 'api-key', purpose: 'generic-secret', value: 'sk_live_1' };

/** A registry as the resolved config builds one: `secretList` is the `config.secrets` entries. */
function registry(credentialList: ResolvedCredential[], secretList: ResolvedSecret[]): SecretRegistry {
  return {
    credentials: new Map(credentialList.map((entry) => [entry.name, entry])),
    secrets: new Map(secretList.map((entry) => [entry.name, entry])),
    allSecrets: new Map([...credentialList.map((entry) => entry.password), ...secretList].map((entry) => [entry.name, entry])),
  };
}

afterEach(() => {
  setSecretRegistry(undefined);
});

describe('credentials.user', () => {
  it('throws AUTH_CREDENTIAL_UNAVAILABLE when the runner is not active', () => {
    expect(() => credentials.user('admin')).toThrow(ConfigurationError);
    expect(() => credentials.user('admin')).toThrow(/runner is active/);
  });

  it('throws AUTH_CREDENTIAL_UNAVAILABLE for an unconfigured name', () => {
    setSecretRegistry(registry([admin], []));
    expect(() => credentials.user('missing')).toThrow(/"missing" is not configured/);
  });

  it('returns a frozen handle exposing username but never the password value', () => {
    setSecretRegistry(registry([admin], []));
    const handle = credentials.user('admin');
    expect(handle.name).toBe('admin');
    expect(handle.username).toBe('admin@example.com');
    expect(Object.isFrozen(handle)).toBe(true);
    expect(Object.isFrozen(handle.password)).toBe(true);
    expect(isSecretReference(handle.password)).toBe(false);
    expect(JSON.stringify(handle)).not.toContain('super-secret-password');
    expect(Object.values(handle)).not.toContain('super-secret-password');
    expect(Object.values(handle.password)).not.toContain('super-secret-password');
  });

  it('replacing the registry swaps the visible credential set', () => {
    setSecretRegistry(registry([admin], []));
    setSecretRegistry(registry([viewer], []));
    expect(() => credentials.user('admin')).toThrow(/not configured/);
    expect(credentials.user('viewer').username).toBe('viewer@example.com');
  });
});

describe('secrets.get', () => {
  it('always returns a frozen generic reference independent of any active registry', () => {
    const before = secrets.get('api-key');
    expect(isSecret(before)).toBe(true);
    expect(isSecretReference(before)).toBe(true);
    expect(Object.isFrozen(before)).toBe(true);
    expect(before).toMatchObject({ name: 'api-key', purpose: 'generic-secret' });

    // Even when a registry without this name (or with a credential of this name) is active,
    // evaluating a config or helper module never crashes at secrets.get().
    setSecretRegistry(registry([admin], [apiKey]));
    const active = secrets.get('api-key');
    const unknown = secrets.get('not-declared-in-active-config');
    const credentialName = secrets.get('admin.password');
    expect(active).toMatchObject({ name: 'api-key', purpose: 'generic-secret' });
    expect(Object.isFrozen(active)).toBe(true);
    expect(Object.values(active)).not.toContain('sk_live_1');
    expect(unknown).toMatchObject({ name: 'not-declared-in-active-config', purpose: 'generic-secret' });
    expect(credentialName).toMatchObject({ name: 'admin.password', purpose: 'generic-secret' });
  });

  it('always refuses to become a string or JSON, so neither a config nor a test can pass the reference off as the value', () => {
    for (const withRegistry of [false, true]) {
      setSecretRegistry(withRegistry ? registry([], [apiKey]) : undefined);
      const ref = secrets.get('API_KEY');
      const refused = expect.objectContaining({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining('secrets.get("API_KEY") is a reference to a secret, not its value'),
      });
      expect(() => `${ref}`).toThrow(refused);
      expect(() => String(ref)).toThrow(refused);
      expect(() => 'key=' + (ref as unknown as string)).toThrow(refused);
      expect(() => ref.toString()).toThrow(refused);
      expect(() => JSON.stringify({ key: ref })).toThrow(refused);
      expect(Object.keys(ref)).toEqual(['name', 'purpose']);
      expect(isSecret(ref)).toBe(true);
    }
  });
});

describe('requireSecret', () => {
  it('resolves a configured secret reference and throws SECRET_UNAVAILABLE for a missing one', () => {
    const store = registry([], [apiKey]);
    expect(requireSecret(secrets.get('api-key'), store)).toBe(apiKey);
    expect(() => requireSecret(secrets.get('missing'), store)).toThrow(expect.objectContaining({ code: 'SECRET_UNAVAILABLE' }));
    expect(() => requireSecret(secrets.get('missing'), store)).toThrow(/E2E_SECRET_MISSING/);
  });

  it('never resolves a credential password from a secrets.get() reference: that is credentials.user(name).password', () => {
    const store = registry([admin], []);
    expect(lookupSecret(secrets.get('admin'), store)).toBeUndefined();
    expect(lookupSecret(secrets.get('admin.password'), store)).toBeUndefined();
    for (const name of ['admin', 'admin.password']) {
      expect(() => requireSecret(secrets.get(name), store)).toThrow(expect.objectContaining({
        code: 'SECRET_UNAVAILABLE',
        message: expect.stringContaining('credential "admin"\'s password is credentials.user("admin").password'),
      }));
    }
    setSecretRegistry(store);
    expect(requireSecret(credentials.user('admin').password, store)).toBe(adminPassword);
  });

  it('keeps a secret and a credential of one name apart', () => {
    const adminSecret: ResolvedSecret = { name: 'admin', purpose: 'generic-secret', value: 'admin-api-key' };
    const store = registry([admin], [adminSecret]);
    setSecretRegistry(store);
    expect(requireSecret(secrets.get('admin'), store)).toBe(adminSecret);
    expect(requireSecret(credentials.user('admin').password, store)).toBe(adminPassword);
  });
});

describe('holdSecretRegistry', () => {
  const withViewer = registry([viewer], []);
  const withAdmin = registry([admin], []);
  const resolves = (name: string): boolean => {
    try {
      credentials.user(name);
      return true;
    } catch {
      return false;
    }
  };

  it('installs the newest registry still held when a hold is released', () => {
    const releaseViewer = holdSecretRegistry(withViewer);
    const releaseAdmin = holdSecretRegistry(withAdmin);
    expect(resolves('admin')).toBe(true);
    releaseAdmin();
    expect(resolves('viewer')).toBe(true);
    expect(resolves('admin')).toBe(false);
    releaseAdmin();
    expect(resolves('viewer')).toBe(true);
    releaseViewer();
    expect(resolves('viewer')).toBe(false);
  });

  it('keeps a newer registry installed when an older hold is released', () => {
    const releaseViewer = holdSecretRegistry(withViewer);
    const releaseAdmin = holdSecretRegistry(withAdmin);
    releaseViewer();
    expect(resolves('admin')).toBe(true);
    releaseAdmin();
    expect(resolves('admin')).toBe(false);
  });

  it('leaves a registry a run installed since in place', () => {
    const release = holdSecretRegistry(withViewer);
    setSecretRegistry(withAdmin);
    release();
    expect(resolves('admin')).toBe(true);
  });
});

describe('withSecretRegistry', () => {
  const withAdmin = registry([admin], []);
  const empty = registry([], []);

  it('scopes credentials.user() across async work without displacing the process-wide registry', async () => {
    const release = holdSecretRegistry(withAdmin);
    try {
      await withSecretRegistry(empty, async () => {
        await Promise.resolve();
        expect(() => credentials.user('admin')).toThrow(/credential "admin" is not configured/);
      });
      expect(credentials.user('admin').username).toBe('admin@example.com');
    } finally {
      release();
    }
  });

  it('still hides the scoped registry inside withConfigSecretReferences', () => {
    withSecretRegistry(withAdmin, () => {
      expect(credentials.user('admin').username).toBe('admin@example.com');
      withConfigSecretReferences(() => {
        expect(() => credentials.user('admin')).toThrow(/only available while the e2e runner is active/);
      });
      expect(credentials.user('admin').username).toBe('admin@example.com');
    });
  });
});
