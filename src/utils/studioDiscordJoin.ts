import { resolveStudioSessionOrigin, studioSocketUrl } from './studioSessionOrigin';

const TICKET = /^dj1\.[A-Za-z0-9_-]{32}$/;
export const isDiscordStudioTicket = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 36 && TICKET.test(value);
const MAX_PENDING_MS = 90_000;

export type DiscordJoinRequest = {
  readonly ticket: string;
  readonly socketUrl: string;
  readonly canAdopt: () => boolean;
};
type Redeem = (request: DiscordJoinRequest) => Promise<void>;

/**
 * Accepts only the transport's opaque, guest-only secret. Neither the Discord
 * event nor the secret can pick the service URL. Receiving is not joining.
 * Redeem is the separate Studio transport integration: it must enforce
 * canAdopt before sending and after receipt, and never reuse room:join.
 */
export class StudioDiscordJoin {
  readonly #socketUrl: string | null;
  readonly #now: () => number;
  #pending: { ticket: string; expires: number } | null = null;
  #generation = 0;
  #active = false;

  constructor(origin: string | null, now: () => number = Date.now) {
    const trusted = resolveStudioSessionOrigin(origin);
    this.#socketUrl = trusted?.protocol === 'https:' ? studioSocketUrl(trusted).href : null;
    this.#now = now;
  }

  receive(value: unknown, optedIn: boolean): boolean {
    if (this.#pending && this.#now() >= this.#pending.expires) this.#pending = null;
    if (!optedIn || this.#active || this.#pending || !this.#socketUrl ||
        !isDiscordStudioTicket(value)) return false;
    this.#pending = { ticket: value, expires: this.#now() + MAX_PENDING_MS };
    return true;
  }

  cancel(): void {
    this.#pending = null;
    this.#generation++;
  }

  /** Invoke from the local confirmation button, never directly from Discord. */
  async confirm(canJoin: () => boolean, redeem: Redeem): Promise<boolean> {
    const pending = this.#pending;
    const socketUrl = this.#socketUrl;
    this.#pending = null;
    if (!pending || !socketUrl || this.#active || this.#now() >= pending.expires || !canJoin()) return false;
    const generation = ++this.#generation;
    const canAdopt = () => this.#generation === generation && canJoin();
    this.#active = true;
    try {
      await redeem({ ticket: pending.ticket, socketUrl, canAdopt });
      return canAdopt();
    } catch {
      return false; // Never propagate remote errors that might include the ticket.
    } finally {
      this.#active = false;
    }
  }
}
