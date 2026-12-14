/** The app under test is the target's: `web()` checks the target's `app` for what a browser needs. */

import { describe, expect, it } from 'vitest';
import { web } from '../../src/index.ts';
import { grantedPermissions, grantPermissions } from '../../src/permissions.ts';

describe('web() and the target app', () => {
  it('needs app.url on the target, and refuses the fields of an installed device app', () => {
    const { validate } = web();
    expect(() => validate!({ url: 'http://localhost:3000' }, {})).not.toThrow();
    expect(() => validate!({}, {})).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('needs app.url') }),
    );
    for (const key of ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const) {
      expect(() => validate!({ url: 'http://localhost:3000', [key]: key === 'launchArguments' ? ['-x'] : 'x' }, {})).toThrowError(
        expect.objectContaining({ message: `declares app.${key}, which describes an installed device app; a web() target opens app.url` }),
      );
    }
  });

  it('takes the app fields core reads and its permissions, and refuses any other', () => {
    const { validate } = web();
    const app = { url: 'http://localhost:3000', basicAuth: { username: 'user', password: '<withheld>' }, identity: 'shop', environment: 'staging', permissions: 'all' };
    expect(() => validate!(app, {})).not.toThrow();
    expect(() => validate!({ url: 'http://localhost:3000', permisions: 'all' }, {})).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app has unknown key "permisions".*did you mean "permissions"/) }),
    );
  });

  it('opens a file app in a browser it launches itself and with no credentials to scope', () => {
    // The harness reads the URL and says so; the engine never parses the scheme itself.
    const fileApp = { fileApp: true };
    const url = 'file:///tmp/site/index.html';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ browser }).validate!({ url }, fileApp)).not.toThrow();
    }
    const hosted = { name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined };
    expect(() => web({ browser: hosted }).validate!({ url }, fileApp)).toThrowError(
      refused('opens a file app.url, which browser provider "hosted" cannot read'),
    );
    expect(() => web({ connect: { cdpEndpoint: () => 'ws://localhost:9222' } }).validate!({ url }, fileApp)).toThrowError(
      refused('web({ connect }) attaches to a browser that may run on another machine'),
    );
    expect(() => web({ headers: { 'x-preview': 'synthetic' } }).validate!({ url }, fileApp)).toThrowError(
      refused("web({ headers }) always goes to the app's origin, which a file does not have"),
    );
    // A host named `file` is not a file app: the harness says nothing, and the options stand.
    expect(() => web({ browser: hosted, headers: { 'x-preview': 'synthetic' } }).validate!({ url: 'file:8443/report' }, {})).not.toThrow();
  });

  it('takes the permissions its browser grants, and grants only', () => {
    const url = 'http://localhost:3000';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web().validate!({ url, permissions: { 'clipboard-read': 'grant', 'clipboard-write': 'grant' } }, {})).not.toThrow();
    expect(() => web({ browser: 'webkit' }).validate!({ url, permissions: { 'clipboard-read': 'grant' } }, {})).not.toThrow();
    expect(() => web({ browser: 'firefox' }).validate!({ url, permissions: { 'clipboard-read': 'grant' } }, {})).toThrowError(
      refused(expect.stringContaining('app.permissions on firefox has unknown key "clipboard-read"')),
    );
    expect(() => web().validate!({ url, permissions: { 'clipboard-wirte': 'grant' } }, {})).toThrowError(
      refused(expect.stringContaining('did you mean "clipboard-write"')),
    );
    for (const permissions of [['camera'], 'some', null]) {
      expect(() => web().validate!({ url, permissions }, {})).toThrowError(
        refused("app.permissions must be 'all' or an object of permission name to grant, deny, or reset"),
      );
    }
    expect(() => web().validate!({ url, permissions: { camera: 'allow' } }, {})).toThrowError(
      refused('app.permissions.camera must be grant, deny, or reset, got "allow"'),
    );
    // An entry a config leaves undefined is no permission at all.
    expect(() => web().validate!({ url, permissions: { camera: 'grant', microphone: undefined } }, {})).not.toThrow();
    expect(grantedPermissions('chromium', { camera: 'grant', microphone: undefined })).toEqual(['camera']);
    for (const state of ['deny', 'reset'] as const) {
      expect(() => web().validate!({ url, permissions: { camera: state } }, {})).toThrowError(
        refused(`app.permissions.camera is ${state}, but a web() target only grants; leave the permission out instead`),
      );
    }
  });

  it('takes \'all\' on every browser, granting each permission that browser grants', () => {
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ browser }).validate!({ url: 'http://localhost:3000', permissions: 'all' }, {})).not.toThrow();
    }
    expect(grantedPermissions('firefox', 'all')).toEqual(['geolocation', 'local-network-access', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock']);
    expect(grantedPermissions('chromium', 'all')).toContain('clipboard-read');
    expect(grantedPermissions('webkit', { camera: 'grant' })).toEqual(['camera']);
    expect(grantedPermissions('webkit', undefined)).toEqual([]);
  });

  it("leaves out, for 'all' only, a permission an older browser refuses as unknown, and grants the rest", async () => {
    /**
     * A context on a browser that knows every type but `localNetworkAccess`, the way Chrome 134 answers over
     * CDP. Like Playwright's, it adds the names to the context's grants before it sends them, so a refused
     * name stays until the grants are cleared.
     */
    const olderChrome = () => {
      let held: string[] = [];
      const sent: string[][] = [];
      return {
        sent,
        async grantPermissions(names: string[]) {
          held = [...new Set([...held, ...names])];
          if (held.includes('local-network-access')) throw new Error('browserContext.grantPermissions: Unknown permission type: localNetworkAccess');
          sent.push(held);
        },
        async clearPermissions() {
          held = [];
        },
      };
    };
    const all = grantedPermissions('chromium', 'all');
    const context = olderChrome();
    await grantPermissions(context, all, true);
    expect(context.sent).toEqual([all.filter((name) => name !== 'local-network-access')]);
    // A named grant keeps the browser's refusal: the user can leave the name out.
    await expect(grantPermissions(olderChrome(), ['geolocation', 'local-network-access'], false)).rejects.toThrow('Unknown permission type: localNetworkAccess');
    // Any other failure is not an unknown name to skip.
    const broken = { grantPermissions: async () => { throw new Error('Target page, context or browser has been closed'); }, clearPermissions: async () => {} };
    await expect(grantPermissions(broken, all, true)).rejects.toThrow('has been closed');
  });
});
