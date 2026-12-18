export type DiscordStudioPresence = 1 | 2 | 3 | 4 | 5 | 6 | null;

/** Native expects a u8: send zero, not null, when clearing. */
export function discordStudioPayload(occupancy: DiscordStudioPresence): { active: boolean; occupancy: number } {
  return { active: occupancy !== null, occupancy: occupancy ?? 0 };
}

interface StudioPresenceView {
  collabStatus: string;
  collabError: string | null;
  collabSelfPeerId: string | null;
  collabPeers: readonly { id: string; isHost?: boolean }[];
}

/** The only outbound value is occupancy; no username, project or join secret. */
export function discordStudioOccupancy(consented: boolean, studio: StudioPresenceView): DiscordStudioPresence {
  if (!consented || studio.collabStatus !== 'connected' || studio.collabError || !studio.collabSelfPeerId) return null;
  const { collabPeers, collabSelfPeerId } = studio;
  if (collabPeers.length < 1 || collabPeers.length > 6 ||
      new Set(collabPeers.map(peer => peer.id)).size !== collabPeers.length ||
      collabPeers.filter(peer => peer.isHost).length !== 1 ||
      !collabPeers.some(peer => peer.id === collabSelfPeerId && peer.isHost)) return null;
  return collabPeers.length as DiscordStudioPresence;
}

/** A clear must always follow any in-flight publish, never overtake it. */
export class DiscordStudioPresenceController {
  private requested: DiscordStudioPresence = null;
  private applied: DiscordStudioPresence = null;
  private needsClear = false;
  private running: Promise<void> | null = null;

  constructor(
    private readonly write: (value: DiscordStudioPresence) => Promise<void>,
    private readonly onFailure: () => void,
  ) {}

  update(value: DiscordStudioPresence): Promise<void> {
    this.requested = value;
    if (!this.running) {
      // Coalesce synchronous store updates before first IPC.
      this.running = Promise.resolve().then(async () => {
        try { await this.drain(); }
        finally { this.running = null; }
        // Catch a new request racing with the final microtask. Never spin on
        // an unsuccessful clear; the next lifecycle event can retry it.
        if (this.requested !== this.applied && !this.needsClear) await this.update(this.requested);
      });
    }
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.requested !== this.applied || this.needsClear) {
      const next = this.needsClear ? null : this.requested;
      try {
        await this.write(next);
        this.applied = next;
        this.needsClear = false;
      } catch {
        // A rejected IPC may already have changed Discord. Disarm and clear.
        this.requested = null;
        this.needsClear = true;
        this.onFailure();
        if (next === null) return;
      }
    }
  }
}
