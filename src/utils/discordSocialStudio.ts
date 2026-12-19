import type { DiscordGuestGrant } from '../engine/collabClient';
import { isDiscordStudioTicket } from './studioDiscordJoin';

export type DiscordSocialStatus = 'off' | 'waiting' | 'ready' | 'failed';
export interface DiscordSocialHost { key: string; occupancy: number }
export interface DiscordSocialStudioView {
  status: DiscordSocialStatus;
  sharing: boolean;
  busy: boolean;
  inviteFailed: boolean;
}
export interface DiscordSocialStudioDriver {
  begin(): Promise<void>;
  poll(): Promise<unknown>;
  take(): Promise<unknown>;
  pollActivity(): Promise<unknown>;
  presence(occupancy: number): Promise<void>;
  publish(input: { partyId: string; ticket: string; occupancy: number; remainingSeconds: number }): Promise<void>;
  clear(): Promise<void>;
  end(): Promise<void>;
}

const EMPTY = { status: 'off', sharing: false, busy: false, inviteFailed: false } as const;
const MAX_TICKET_LIFE_MS = 90_000;
const MAX_DISCORD_WAIT_MS = 90_000;

export function discordStudioPartyId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return 'mp1.' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

/** No SDK mutation bypasses the same ordered queue. Epochs drop stale mints. */
export class DiscordSocialStudioController {
  private state: DiscordSocialStudioView = EMPTY;
  private enabled = false;
  private sequence = 0;
  private authGeneration = 0;
  private host: DiscordSocialHost | null = null;
  private expiry = 0;
  private waitUntil = 0;
  private sent: number | 'dirty' | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly driver: DiscordSocialStudioDriver,
    private readonly mint: () => Promise<DiscordGuestGrant | null>,
    private readonly revoke: () => void,
    private readonly onState: (state: DiscordSocialStudioView) => void,
    private readonly onInvite: (ticket: string) => void,
    private readonly now = Date.now,
    private readonly partyId = discordStudioPartyId,
  ) {}

  private update(patch: Partial<DiscordSocialStudioView>): void {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  private ordered<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  private invalidate(): void {
    this.sequence++;
    if (this.state.sharing || this.state.busy) this.revoke();
    this.expiry = 0;
    this.update({ sharing: false, busy: false, inviteFailed: false });
  }

  setEnabled(enabled: boolean): Promise<void> {
    if (this.enabled === enabled) return Promise.resolve();
    this.enabled = enabled;
    const generation = ++this.authGeneration;
    this.invalidate();
    this.waitUntil = enabled ? this.now() + MAX_DISCORD_WAIT_MS : 0;
    this.update({ status: enabled ? 'waiting' : 'off' });
    return this.ordered(async () => {
      this.sent = null;
      if (!enabled) {
        // A publish may have been accepted before the renderer saw a failure.
        try { await this.driver.clear(); }
        finally { await this.driver.end(); }
      } else if (this.enabled && generation === this.authGeneration) {
        try { await this.driver.begin(); }
        catch { await this.fail(); }
      }
    });
  }

  setHost(host: DiscordSocialHost | null): Promise<void> {
    if (host && (!host.key || !Number.isInteger(host.occupancy) || host.occupancy < 1 || host.occupancy > 6)) host = null;
    if (this.host?.key === host?.key && this.host?.occupancy === host?.occupancy) return Promise.resolve();
    this.host = host;
    this.invalidate();
    return this.ordered(async () => { await this.synchronizePresence(); });
  }

  poll(): Promise<void> {
    return this.ordered(async () => {
      if (!this.enabled) return;
      try {
        const status = await this.driver.poll();
        if (!this.enabled) return;
        if (status === 'failed') { await this.fail(); return; }
        if (status !== 'ready') {
          if (this.state.status === 'ready') {
            this.waitUntil = this.now() + MAX_DISCORD_WAIT_MS;
            this.invalidate();
            try { await this.driver.clear(); }
            finally { this.sent = null; }
          }
          if (this.now() >= this.waitUntil) await this.fail();
          else this.update({ status: 'waiting' });
          return;
        }
        this.waitUntil = 0;
        if (this.state.status !== 'ready') this.update({ status: 'ready' });
        if (this.expiry && this.now() >= this.expiry) this.invalidate();
        if (this.expiry && this.state.busy) {
          const generation = this.sequence;
          const activity = await this.driver.pollActivity();
          if (!this.enabled || generation !== this.sequence) return;
          if (activity === 'published') this.update({ sharing: true, busy: false });
          else if (activity !== 'pending') {
            this.invalidate();
            this.update({ inviteFailed: true });
          }
        }
        await this.synchronizePresence();
        if (!this.enabled || this.state.status !== 'ready') return;
        const received = await this.driver.take();
        if (this.enabled && this.state.status === 'ready' && isDiscordStudioTicket(received)) this.onInvite(received);
      } catch { await this.fail(); }
    });
  }

  share(): Promise<boolean> {
    if (!this.enabled || this.state.status !== 'ready' || this.state.busy || this.state.sharing ||
        !this.host || this.host.occupancy >= 6) return Promise.resolve(false);
    const generation = ++this.sequence;
    this.update({ busy: true, inviteFailed: false });
    return this.ordered(async () => {
      let accepted = false;
      const mayShare = () => this.enabled && this.state.status === 'ready' &&
        generation === this.sequence && !!this.host && this.host.occupancy < 6;
      try {
        if (!mayShare()) return false;
        const grant = await this.mint();
        if (!mayShare() || !grant || !isDiscordStudioTicket(grant.ticket) ||
            !Number.isSafeInteger(grant.issuedAt) || !Number.isSafeInteger(grant.expiresAt) ||
            grant.expiresAt <= grant.issuedAt || grant.expiresAt - grant.issuedAt > MAX_TICKET_LIFE_MS) return false;
        const remainingSeconds = Math.floor((grant.expiresAt - this.now()) / 1000);
        if (remainingSeconds < 1 || remainingSeconds > 90) return false;
        // Mark stale immediately: if state changes during the SDK call, a
        // queued generic publish or clear must overwrite even a successful write.
        this.sent = 'dirty';
        await this.driver.publish({ ticket: grant.ticket, partyId: this.partyId(),
          occupancy: this.host!.occupancy, remainingSeconds });
        if (!mayShare()) return false;
        this.expiry = grant.expiresAt;
        // Wait for the SDK operation-specific acknowledgement before showing Join as live.
        accepted = true;
        return true;
      } catch { await this.fail(); return false; }
      finally {
        if (!accepted && generation === this.sequence) this.revoke();
        if (!accepted && generation === this.sequence) this.update({ busy: false });
      }
    });
  }

  stopSharing(): Promise<void> {
    this.invalidate();
    return this.ordered(async () => { await this.synchronizePresence(); });
  }

  private async synchronizePresence(): Promise<void> {
    if (!this.enabled || this.state.status !== 'ready' || this.expiry) return;
    const occupancy = this.host?.occupancy ?? null;
    if (this.sent === occupancy) return;
    try {
      if (occupancy !== null) await this.driver.presence(occupancy);
      else await this.driver.clear();
      this.sent = occupancy;
    } catch { await this.fail(); }
  }

  private async fail(): Promise<void> {
    if (!this.enabled) return;
    this.enabled = false;
    this.authGeneration++;
    this.invalidate();
    this.sent = null;
    this.update({ status: 'failed' });
    try { await this.driver.clear(); }
    catch { /* End still removes the activity. */ }
    try { await this.driver.end(); }
    catch { /* Local state remains opt-out. */ }
  }
}
