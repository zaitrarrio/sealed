import { DurableObject } from "cloudflare:workers";
import { currentCard, handleCard } from "./cards.ts";
import { handleIdentity } from "./identity.mjs";

// One unguessable reference per public card. Enforce expiry on every read,
// even if the cleanup alarm runs late. The content is never an authorization.
export class PublicCard extends DurableObject {
  async store(entry) {
    if (!currentCard(entry)) throw new Error("Expired");
    const db = this.ctx.storage;
    await db.setAlarm(entry.expires);
    await db.put("entry", entry);
  }
  async read() {
    return currentCard(await this.ctx.storage.get("entry"));
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/cards" || path.startsWith("/cards/")) return handleCard(request, env);
    if (path.startsWith("/auth/")) return handleIdentity(request, env);
    return env.ASSETS.fetch(request);
  }
};
