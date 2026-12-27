/**
 * Remove the incoming fragment before loading the standard client, including
 * when the workspace is locked. Keep the link in memory only until it has
 * been encrypted by PairingWorkspace. No relay calls or approvals here.
 */
type Capture = { capture(link: string, expectedId: string): Promise<string> };
type Landing = { id: string; link: string; saving?: Promise<void> };

export class InvitationLanding {
  private entry?: Landing;
  private expiry?: ReturnType<typeof setTimeout>;

  scrub(location: Pick<Location, "hash" | "origin" | "pathname" | "search">, history: Pick<History, "state" | "replaceState">) {
    const { hash, origin, pathname, search } = location;
    if (!/^\/i\//i.test(pathname) || !hash) return;
    history.replaceState(history.state, "", pathname);
    this.clear();
    const id = /^\/i\/([A-Za-z0-9_-]{22})\/?$/.exec(pathname)?.[1];
    if (!id || search || !/^#[A-Za-z0-9_-]{22}$/.test(hash)) return;
    this.entry = { id, link: origin + pathname + hash };
    // The relay and signed record enforce the original, possibly earlier expiry.
    this.expiry = setTimeout(() => this.clear(), 60 * 60_000);
  }

  private clear() {
    clearTimeout(this.expiry);
    this.entry = undefined;
  }

  async persist(id: string, workspace: Capture) {
    const entry = this.entry;
    if (!entry || entry.id !== id) return;
    entry.saving ??= workspace.capture(entry.link, id).then(() => {
      if (this.entry === entry) this.clear();
    }).catch((error: unknown) => {
      entry.saving = undefined;
      throw error;
    });
    await entry.saving;
  }
}

export const invitationLanding = new InvitationLanding();
