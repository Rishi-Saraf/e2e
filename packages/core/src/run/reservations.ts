import { E2EError } from '../internal/errors.ts';
import { cancelledError, withAbort } from '../internal/time.ts';

export interface HostAllocation {
  readonly reservedResources: readonly string[];
  readonly limit?: number | undefined;
}

export type HostAvailability = (HostAllocation & { readonly fixed: number; readonly occupied: number }) | 'blocked';

export interface HostReservation {
  readonly ready: Promise<HostAvailability>;
  commit(allocation: HostAllocation | 'abandoned'): void;
  release(): void;
}

export type ReserveHost = (engine: string, target: string) => HostReservation;

/** Slot contention can clear between attempts without a configuration change. */
export function resourceBusy(message: string): E2EError {
  return new E2EError('infrastructure', 'ENGINE_FAILURE', message, { retryable: true });
}

/** Wait for earlier allocations to commit before picking a resource. */
export async function availability(reservation: HostReservation, engine: string, signal: AbortSignal) {
  const held = await withAbort(reservation.ready, signal, cancelledError);
  if (held === 'blocked') {
    throw resourceBusy(`engine ${engine} is still releasing a cancelled reservation`);
  }
  return held;
}

/** Fixed allocations and live hosts. Only provisioning is serialized, per engine. */
export class HostReservations {
  private readonly blocked = new Map<string, HostReservation>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly hosts = new Map<HostReservation, HostAllocation & { engine: string; target: string }>();

  constructor(private readonly fixed?: (engine: string, target: string) => {
    readonly reservedResources: readonly string[];
    readonly count: number;
    readonly limit: number | undefined;
  }) {}

  /** A failed or cancelled startup releases its turn even if it never commits. */
  readonly reserve: ReserveHost = (engine, target) => {
    const previous = this.pending.get(engine) ?? Promise.resolve();
    let done!: () => void;
    const turn = new Promise<void>((resolve) => { done = resolve; });
    const tail = previous.then(() => turn);
    this.pending.set(engine, tail);
    void tail.then(() => {
      if (this.pending.get(engine) === tail) this.pending.delete(engine);
    });
    const reservation: HostReservation = {
      ready: previous.then(() => {
        if (this.blocked.has(engine)) return 'blocked';
        const base = this.fixed?.(engine, target);
        const reservedResources = [...(base?.reservedResources ?? [])];
        const fixed = base?.count ?? 0;
        let occupied = fixed;
        let limit = base?.limit;
        for (const host of this.hosts.values()) {
          if (host.engine !== engine) continue;
          reservedResources.push(...host.reservedResources);
          if (host.target !== target) continue;
          occupied++;
          if (host.limit !== undefined) limit = Math.min(limit ?? host.limit, host.limit);
        }
        return { fixed, occupied, limit, reservedResources };
      }),
      commit: (allocation) => {
        if (allocation === 'abandoned') this.blocked.set(engine, reservation);
        else this.hosts.set(reservation, { engine, target, ...allocation });
        done();
      },
      release: () => {
        if (this.blocked.get(engine) === reservation) this.blocked.delete(engine);
        this.hosts.delete(reservation);
        done();
      },
    };
    return reservation;
  };
}
