import { afterEach, expect, it, vi } from 'vitest';
import type { DriverRequest } from '../../src/driver.ts';

const mocks = vi.hoisted(() => ({ order: [] as string[], ensure: vi.fn(), list: vi.fn() }));
vi.mock('agent-device', () => ({
  ensureDaemon: async (options: unknown) => { mocks.order.push('ensure'); mocks.ensure(options); return {}; },
  createAgentDeviceClient: () => ({ devices: { list: async () => { mocks.order.push('list'); return mocks.list(); } } }),
}));
afterEach(() => { mocks.order.length = 0; vi.restoreAllMocks(); vi.resetAllMocks(); vi.resetModules(); });

/** Runs the driver process's `start` on `request` and returns the message it sends back. */
async function start(request: DriverRequest): Promise<unknown> {
  const once = vi.spyOn(process, 'once');
  await import('../../src/driver.ts');
  const listener = once.mock.calls.find(([event]) => event === 'message')![1] as (request: DriverRequest) => void;
  process.removeListener('message', listener);
  let complete!: (message: unknown) => void;
  const sent = new Promise<unknown>((resolve) => { complete = resolve; });
  vi.spyOn(process, 'send').mockImplementation((message) => { complete(message); return true; });
  listener(request);
  return sent;
}

it('starts the daemon in the lease state directory before listing devices', async () => {
  mocks.list.mockResolvedValue([{ id: 'SIM-1' }]);
  await expect(start({ stateDir: '/daemon', udid: 'SIM-1' })).resolves.toEqual({ ok: true });
  // agent-device 0.22 clients only attach, so listing first would fail with daemon-not-running.
  expect(mocks.order).toEqual(['ensure', 'list']);
  expect(mocks.ensure).toHaveBeenCalledWith(expect.objectContaining({ stateDir: '/daemon' }));
});
