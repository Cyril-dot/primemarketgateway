/**
 * Provider registry (architecture §19.2).
 *
 * Adapters self-register at boot; DB config rows decide which get instantiated
 * and enabled. Adding a gateway is one folder + one registry entry + one config
 * row, and nothing in packages/core changes.
 *
 * Versions register side by side (§19.5). 'nalo@v1' and a future 'nalo@v2' are
 * distinct entries with distinct config rows, and you shift traffic between them
 * by editing `weight` in the database — no deploy, and rollback is the same edit
 * in reverse.
 */

import type { PaymentProvider, ProviderFactory, ProviderConfigRow } from '@primemarketpay/providers-contract';

const entryKey = (providerKey: string, version: string, mode: string) => `${providerKey}@${version}:${mode}`;

export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>();
  private readonly instances = new Map<string, PaymentProvider>();
  private readonly configs = new Map<string, ProviderConfigRow>();

  register(providerKey: string, version: string, factory: ProviderFactory): void {
    this.factories.set(`${providerKey}@${version}`, factory);
  }

  /** Called at boot and whenever config changes. Instantiates only enabled rows. */
  loadConfigs(rows: readonly ProviderConfigRow[]): void {
    this.instances.clear();
    this.configs.clear();

    for (const row of rows) {
      if (!row.enabled) continue;
      const factory = this.factories.get(`${row.providerKey}@${row.adapterVersion}`);
      if (!factory) {
        throw new Error(
          `Config row references ${row.providerKey}@${row.adapterVersion} but no adapter registered. ` +
            `A config row for an unregistered adapter means in-flight charges on that version cannot be resolved.`,
        );
      }
      const id = entryKey(row.providerKey, row.adapterVersion, row.mode);
      this.instances.set(id, factory(row));
      this.configs.set(id, row);
    }
  }

  resolve(providerKey: string, version: string, mode: 'test' | 'live'): PaymentProvider {
    const p = this.instances.get(entryKey(providerKey, version, mode));
    if (!p) throw new Error(`No enabled provider ${providerKey}@${version} in ${mode} mode`);
    return p;
  }

  /**
   * §19.5: route inbound callbacks by the adapter_version recorded on the
   * ORIGINATING ProviderAttempt, never by current config. Get this wrong and
   * every in-flight payment at cutover becomes an orphan.
   */
  resolveForCallback(providerKey: string, recordedVersion: string, mode: 'test' | 'live'): PaymentProvider {
    return this.resolve(providerKey, recordedVersion, mode);
  }

  configFor(p: PaymentProvider): ProviderConfigRow | undefined {
    return this.configs.get(entryKey(p.key, p.version, p.mode));
  }

  all(mode: 'test' | 'live'): PaymentProvider[] {
    return [...this.instances.values()].filter((p) => p.mode === mode);
  }
}

/* ------------------------------------------------------------------ *
 * Circuit breaker (architecture §8)
 * ------------------------------------------------------------------ */

type BreakerState = 'closed' | 'open' | 'half_open';

interface BreakerEntry {
  state: BreakerState;
  consecutiveFailures: number;
  openedAtMs: number;
  recentOutcomes: boolean[];
}

/**
 * Per provider per network: 5 consecutive failures → open 60s → half-open probe.
 *
 * Scoped per network deliberately. "MTN is down on Nalo" is a routine event in
 * Ghana and should divert only MTN traffic; opening the whole provider would
 * needlessly move Telecel and AirtelTigo charges that were succeeding fine.
 */
export class CircuitBreaker {
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(
    private readonly threshold = 5,
    private readonly openMs = 60_000,
    private readonly windowSize = 20,
  ) {}

  private key(providerKey: string, network?: string): string {
    return `${providerKey}:${network ?? 'any'}`;
  }

  isClosed(providerKey: string, network?: string): boolean {
    const e = this.entries.get(this.key(providerKey, network));
    if (!e || e.state === 'closed') return true;
    if (e.state === 'open' && Date.now() - e.openedAtMs >= this.openMs) {
      e.state = 'half_open'; // let one probe through
      return true;
    }
    return e.state === 'half_open';
  }

  recordSuccess(providerKey: string, network?: string): void {
    const e = this.ensure(providerKey, network);
    e.consecutiveFailures = 0;
    e.state = 'closed';
    this.push(e, true);
  }

  recordFailure(providerKey: string, network?: string): void {
    const e = this.ensure(providerKey, network);
    e.consecutiveFailures += 1;
    this.push(e, false);
    if (e.consecutiveFailures >= this.threshold) {
      e.state = 'open';
      e.openedAtMs = Date.now();
    }
  }

  /** Recent success rate, for the routing engine's health filter and the dashboard. */
  successRate(providerKey: string, network?: string): number {
    const e = this.entries.get(this.key(providerKey, network));
    if (!e || e.recentOutcomes.length === 0) return 1;
    return e.recentOutcomes.filter(Boolean).length / e.recentOutcomes.length;
  }

  snapshot(): Record<string, { state: BreakerState; successRate: number }> {
    const out: Record<string, { state: BreakerState; successRate: number }> = {};
    for (const [k, e] of this.entries) {
      out[k] = {
        state: e.state,
        successRate: e.recentOutcomes.length ? e.recentOutcomes.filter(Boolean).length / e.recentOutcomes.length : 1,
      };
    }
    return out;
  }

  private ensure(providerKey: string, network?: string): BreakerEntry {
    const k = this.key(providerKey, network);
    let e = this.entries.get(k);
    if (!e) {
      e = { state: 'closed', consecutiveFailures: 0, openedAtMs: 0, recentOutcomes: [] };
      this.entries.set(k, e);
    }
    return e;
  }

  private push(e: BreakerEntry, ok: boolean): void {
    e.recentOutcomes.push(ok);
    if (e.recentOutcomes.length > this.windowSize) e.recentOutcomes.shift();
  }
}
