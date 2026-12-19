import { createHash, randomBytes } from 'node:crypto';

const TICKET = /^dj1\.[A-Za-z0-9_-]{32}$/;
const TTL = 90_000;
const BUDGET_WINDOW = 60_000;
const MAX_ISSUED = 8;
const MAX_OUTSTANDING = 5;
function digest(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

/** Memory-only capabilities bound to one live hosting connection and one project room. */
export class StudioDiscordTickets<Owner extends object> {
  private outstanding = new Map<string, { roomId: string; owner: Owner; expiresAt: number }>();
  private budgets = new Map<string, { at: number; count: number }>();

  private prune(now: number) {
    for (const [id, entry] of this.outstanding) if (entry.expiresAt <= now) this.outstanding.delete(id);
    for (const [room, entry] of this.budgets) if (entry.at + BUDGET_WINDOW <= now) this.budgets.delete(room);
  }

  issue(roomId: string, owner: Owner, now: number) {
    this.prune(now);
    const budget = this.budgets.get(roomId) ?? { at: now, count: 0 };
    if (budget.count >= MAX_ISSUED) return null;
    let roomCount = 0;
    for (const entry of this.outstanding.values()) if (entry.roomId === roomId) roomCount += 1;
    if (roomCount >= MAX_OUTSTANDING) return null;
    let ticket: string, id: string;
    do {
      ticket = 'dj1.' + randomBytes(24).toString('base64url');
      id = digest(ticket);
    } while (this.outstanding.has(id));
    const expiresAt = now + TTL;
    this.outstanding.set(id, { roomId, owner, expiresAt });
    this.budgets.set(roomId, { ...budget, count: budget.count + 1 });
    return { ticket, issuedAt: now, expiresAt };
  }

  /** Consumes even if the room becomes full: a disclosed token is never reusable. */
  take(ticket: unknown, now: number) {
    this.prune(now);
    if (typeof ticket !== 'string' || ticket.length !== 36 || !TICKET.test(ticket)) return null;
    const id = digest(ticket);
    const entry = this.outstanding.get(id);
    if (!entry) return null;
    this.outstanding.delete(id);
    return entry;
  }

  revoke(owner: Owner) {
    for (const [id, entry] of this.outstanding) if (entry.owner === owner) this.outstanding.delete(id);
  }
}
