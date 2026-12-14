import { afterEach, expect, it, vi } from 'vitest';
import type { DriverRequest } from '../../src/lease/driver.ts';

const mocks = vi.hoisted(() => ({ allocate: vi.fn(), create: vi.fn(), ensure: vi.fn(async (_options: unknown) => ({})) }));
vi.mock('agent-device', () => ({
  ensureDaemon: mocks.ensure,
  createAgentDeviceClient: (config: unknown) => { mocks.create(config); return { leases: { allocate: mocks.allocate } }; },
}));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.resetModules(); });

async function answer(request: DriverRequest): Promise<unknown> {
  const once = vi.spyOn(process, 'once');
  await import('../../src/lease/driver.ts');
  const listener = once.mock.calls.find(([event]) => event === 'message')![1] as (request: DriverRequest) => void;
  process.removeListener('message', listener);
  let complete!: (message: unknown) => void;
  const sent = new Promise<unknown>((resolve) => { complete = resolve; });
  vi.spyOn(process, 'send').mockImplementation((message) => { complete(message); return true; });
  listener(request);
  return sent;
}

const allocate = { tenant: 'browserstack', runId: 'run', leaseProvider: 'browserstack', retainOnClose: true };

it('starts the daemon in its state directory, allocates from it, and reports the grant', async () => {
  mocks.allocate.mockResolvedValue({ leaseId: 'lease', tenantId: 'browserstack', runId: 'run', backend: 'ios-instance', retainOnClose: true });
  await expect(answer({ stateDir: '/daemon', allocate })).resolves.toEqual({ grant: { leaseId: 'lease', tenantId: 'browserstack', runId: 'run', retainOnClose: true } });
  expect(mocks.ensure).toHaveBeenCalledWith({ stateDir: '/daemon' });
  expect(mocks.ensure.mock.invocationCallOrder[0]).toBeLessThan(mocks.allocate.mock.invocationCallOrder[0]!);
  expect(mocks.create).toHaveBeenCalledWith({ stateDir: '/daemon', session: expect.stringMatching(/^e2e-lease-[0-9a-f]{8}$/) });
  expect(mocks.allocate).toHaveBeenCalledWith(allocate);
});

it('reports a daemon that did not keep the lease', async () => {
  mocks.allocate.mockResolvedValueOnce({ leaseId: 'lease', tenantId: 'browserstack', runId: 'run', backend: 'ios-instance' });
  await expect(answer({ stateDir: '/daemon', allocate })).resolves.toMatchObject({ grant: { retainOnClose: false } });
});

it('reports a daemon that did not start', async () => {
  mocks.ensure.mockRejectedValueOnce(new Error('daemon did not start'));
  await expect(answer({ stateDir: '/daemon', allocate })).resolves.toEqual({ error: 'daemon did not start' });
  expect(mocks.allocate).not.toHaveBeenCalled();
});

it('reports an allocation error', async () => {
  mocks.allocate.mockRejectedValueOnce(new Error('No device named Pixel 99'));
  await expect(answer({ stateDir: '/daemon', allocate })).resolves.toEqual({ error: 'No device named Pixel 99' });
});
