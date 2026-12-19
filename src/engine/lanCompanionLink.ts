import {
  readLanHostMessage,
  readLanSessionCommand,
  type LanCommand,
  type LanCommandMessage,
  type LanResultMessage,
  type LanSessionMessage,
} from '../utils/lanSessionProtocol';

type Outcome = LanResultMessage['status'];
type LinkPhase = 'unpaired' | 'pairing' | 'paired' | 'error';
type Timer = ReturnType<typeof setTimeout>;

export interface ApprovedLanChannel {
  // This must represent a single native, authenticated, host-approved
  // pairing, not an app-supplied endpoint or a reusable browser connection.
  send: (message: LanCommandMessage) => Promise<void>;
  // Must close this specific native lease, never the current global link.
  disconnect: () => Promise<void>;
}

export interface CompanionState {
  status: LinkPhase;
  snapshot: LanSessionMessage | null;
}

interface Pending {
  id: string;
  revision: number;
  receipt: LanResultMessage | null;
  timer: Timer;
  finish: (status: Outcome) => void;
}

/** Side-effect-free until a caller attaches an approved native channel. */
export class LanCompanionLink {
  private channel: ApprovedLanChannel | null = null;
  private snapshot: LanSessionMessage | null = null;
  private pending: Pending | null = null;
  private status: LinkPhase = 'unpaired';
  private activatedChannels = new WeakSet<ApprovedLanChannel>();

  constructor(
    private readonly changed: (state: CompanionState) => void,
    private readonly commandId: () => string = () => crypto.randomUUID(),
    private readonly timeoutMs = 6_000,
  ) {}

  attachApproved(channel: ApprovedLanChannel): boolean {
    // Never reuse handlers from an expired pairing, even if late messages
    // continue arriving from its native socket.
    if (this.activatedChannels.has(channel)) return false;
    this.close();
    this.activatedChannels.add(channel);
    this.channel = channel;
    this.status = 'pairing';
    this.report();
    return true;
  }

  accept(channel: ApprovedLanChannel, raw: unknown): void {
    if (this.channel !== channel) return;
    const message = readLanHostMessage(raw);
    if (!message || (this.snapshot && message.sessionId !== this.snapshot.sessionId)) {
      this.close('error');
      return;
    }

    if (message.type === 'session') {
      if (!this.snapshot || message.revision > this.snapshot.revision) {
        this.snapshot = message;
        this.status = 'paired';
        this.report();
      }
    } else {
      const inFlight = this.pending;
      if (!inFlight || !this.snapshot || message.commandId !== inFlight.id) return;
      if (message.revision < inFlight.revision) {
        this.close('error');
        return;
      }
      inFlight.receipt = message;
    }
    this.finishWhenCurrent();
  }

  submit(request: {sessionId: string; revision: number; command: LanCommand}): Promise<Outcome> {
    const channel = this.channel;
    const live = this.snapshot;
    if (!channel || !live || this.status !== 'paired' || this.pending) return Promise.resolve('rejected');
    if (request.sessionId !== live.sessionId || request.revision !== live.revision) return Promise.resolve('stale');
    if (!live.session.writable || !live.session.capabilities.includes(request.command.kind)) {
      return Promise.resolve('rejected');
    }
    const command = readLanSessionCommand({
      version: 1, type: 'command', sessionId: live.sessionId, revision: live.revision,
      commandId: this.commandId(), command: request.command,
    });
    if (!command) return Promise.resolve('rejected');
    const trackId = 'trackId' in command.command ? command.command.trackId : null;
    if (trackId && !live.session.tracks.some((track) => track.id === trackId)) return Promise.resolve('rejected');
    return new Promise<Outcome>((finish) => {
      const timer = setTimeout(() => {
        if (this.channel === channel && this.pending?.id === command.commandId) this.close('error');
      }, this.timeoutMs);
      this.pending = {id: command.commandId, revision: command.revision, timer, finish, receipt: null};
      Promise.resolve().then(() => {
        if (this.channel === channel && this.pending?.id === command.commandId) return channel.send(command);
      }).catch(() => {
        if (this.channel === channel && this.pending?.id === command.commandId) this.close('error');
      });
    });
  }

  channelLost(channel: ApprovedLanChannel): void {
    if (this.channel === channel) this.close('error');
  }

  disconnect(): void { this.close(); }

  private finishWhenCurrent(): void {
    const work = this.pending;
    if (!work?.receipt || !this.snapshot || this.snapshot.revision < work.receipt.revision) return;
    this.pending = null;
    clearTimeout(work.timer);
    work.finish(work.receipt.status);
  }

  private close(next: 'unpaired' | 'error' = 'unpaired'): void {
    const old = this.channel;
    const work = this.pending;
    const dirty = this.status !== next || !!this.snapshot;
    this.channel = null;
    this.snapshot = null;
    this.pending = null;
    this.status = next;
    if (work) {
      clearTimeout(work.timer);
      work.finish('rejected');
    }
    if (old) Promise.resolve().then(() => old.disconnect()).catch(() => { /* transport close is best effort */ });
    if (dirty) this.report();
  }

  private report(): void {
    this.changed({status: this.status, snapshot: this.snapshot});
  }
}
