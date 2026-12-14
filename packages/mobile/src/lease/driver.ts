import { createAgentDeviceClient, ensureDaemon, type LeaseAllocateOptions } from 'agent-device';
import { leaseSession } from './session.ts';

/** One lease allocation from the daemon in `stateDir`, run in its own process so the daemon gets that process's environment. */
export interface DriverRequest {
  stateDir: string;
  allocate: LeaseAllocateOptions;
}

export interface DriverGrant {
  leaseId: string;
  tenantId: string;
  runId: string;
  retainOnClose: boolean;
}

process.once('message', (request: DriverRequest) => {
  void allocate(request).then(
    (grant) => process.send?.({ grant }, () => process.disconnect?.()),
    (cause: unknown) => process.send?.({ error: cause instanceof Error ? cause.message : String(cause) }, () => process.disconnect?.()),
  );
});

async function allocate({ stateDir, allocate: options }: DriverRequest): Promise<DriverGrant> {
  // The daemon starts from this process, so it inherits the lease's credentials and plugin home.
  await ensureDaemon({ stateDir });
  const lease = await createAgentDeviceClient({ stateDir, session: leaseSession(stateDir) }).leases.allocate(options);
  return { leaseId: lease.leaseId, tenantId: lease.tenantId, runId: lease.runId, retainOnClose: lease.retainOnClose === true };
}
