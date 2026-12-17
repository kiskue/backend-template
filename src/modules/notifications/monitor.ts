import { setTimeout as wait } from 'node:timers/promises';
import type { AlertService } from './alert.service.js';

export interface Watch {
  kind: string;
  /** Starts the sentence "… for 2 minutes". */
  problem: string;
  works: () => Promise<boolean>;
  /** How long it may be down before somebody is told. */
  afterMs: number;
}

const EVERY_MS = 20_000;

/** Runs in the API and raises an alert when something it depends on stays down. */
export class Monitor {
  private readonly downSince = new Map<string, number>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly watches: Watch[],
    private readonly alerts: Pick<AlertService, 'raise'>,
  ) {}

  async check(now = Date.now()): Promise<void> {
    for (const { kind, problem, works, afterMs } of this.watches) {
      if (await works().catch(() => false)) {
        this.downSince.delete(kind);
        continue;
      }
      const since = this.downSince.get(kind) ?? now;
      this.downSince.set(kind, since);
      if (now - since < afterMs) continue;
      const minutes = Math.round((now - since) / 60_000);
      await this.alerts.raise(kind, `${problem} for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`);
    }
  }

  async run(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      await this.check();
      await wait(EVERY_MS, undefined, { signal: this.stopping.signal, ref: false }).catch(() => undefined);
    }
  }

  stop(): void {
    this.stopping.abort();
  }
}
