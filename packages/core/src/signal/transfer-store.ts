/** One in-memory Direct/Room session per client, independent of screen mounts and presentation. */
import type { ShareSession, UploadProgress } from "../protocol/direct";
import type { OneTimeMethod } from "./send-draft";

export interface ActiveShare {
  session: ShareSession;
  abort: AbortController;
  anyApproved: boolean;
  startedAt: number;
  presentation: OneTimeMethod;
  owner: string;
  fromSend: boolean;
  progress?: UploadProgress;
  uploadError?: string;
  placementError?: string;
  cancelling?: boolean;
}

export class TransferSessionStore {
  private active: ActiveShare | null = null;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.active;
  get current() { return this.active; }

  private set(next: ActiveShare | null) {
    this.active = next;
    this.listeners.forEach(listener => listener());
  }

  update(abort: AbortController, patch: Partial<Pick<ActiveShare, "progress" | "uploadError" | "placementError" | "presentation" | "cancelling" | "anyApproved">>) {
    if (this.active?.abort === abort) this.set({ ...this.active, ...patch });
  }

  adopt(session: ShareSession, abort: AbortController, owner: string, method?: OneTimeMethod) {
    if (this.active) {
      abort.abort();
      void session.cancel().catch(() => undefined);
      throw new Error("Finish the current transfer before starting another.");
    }
    this.set({ session, abort, owner, presentation: method ?? "qr", fromSend: !!method, anyApproved: false, startedAt: Date.now() });
  }

  markApproved() {
    if (this.active && !this.active.anyApproved) this.update(this.active.abort, { anyApproved: true });
  }

  async cancel() {
    const cur = this.active;
    if (!cur || cur.cancelling) return;
    this.update(cur.abort, { cancelling: true });
    cur.abort.abort();
    try {
      await cur.session.cancel();
      if (this.active?.abort === cur.abort) this.set(null);
    } catch (e) {
      // A dropped network reply is not proof the remote transfer stopped. Keep a retry handle.
      this.update(cur.abort, { cancelling: false });
      throw e;
    }
  }

  release() { this.set(null); }
}
