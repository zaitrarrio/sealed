import { hash, open, seal, type Packet, type PublicDevice } from "@sealed/core/enterprise/crypto";
import { active, identifier, policy, type Profile } from "./workspace";

export type Delivery = { type: "sealed-delivery"; id: string; expires: number; packet: Packet };
export const maxFile = 8 * 1024 * 1024;
const ttl = 30 * 60_000;
const scope = (id: string, expires: number) => ["sealed/private/2", policy, id, expires].join("/");
export function peer(profile: Profile, id: string, now = Date.now()): PublicDevice {
  const device = active(profile, now).slice(1).find(d => d.id === id);
  if (!device) throw new Error("Verify the other device in Devices before continuing.");
  return device;
}

export function prepare(profile: Profile, recipient: string, bytes: Uint8Array, now = Date.now()): Delivery {
  const target = peer(profile, recipient, now);
  if (!bytes.length || bytes.length > maxFile) throw new Error("Choose a nonempty file up to 8 MiB.");
  const expires = now + ttl, id = identifier();
  return { type: "sealed-delivery", id, expires, packet: seal(profile.device, target, scope(id, expires), bytes) };
}

export function inspect(profile: Profile, item: Delivery, now = Date.now()) {
  if (item?.type !== "sealed-delivery" || Object.keys(item).sort().join() !== "expires,id,packet,type"
    || typeof item.id !== "string" || !/^[\w-]{32}$/.test(item.id) || !Number.isSafeInteger(item.expires)
    || now >= item.expires || now < item.expires - ttl || item.packet?.recipient !== profile.device.public.id
    || profile.used.includes(item.id)) throw new Error("Wrong recipient, expired or already handled. Ask for a fresh delivery.");
  return peer(profile, item.packet.sender, now);
}

export function receive(profile: Profile, item: Delivery, now = Date.now()) {
  const sender = inspect(profile, item, now);
  const bytes = open(profile.device, sender, scope(item.id, item.expires), item.packet);
  if (!bytes.length || bytes.length > maxFile) {
    bytes.fill(0);
    throw new Error("Invalid size.");
  }
  return bytes;
}

export function comparison(item: Delivery) {
  return hash(["sealed/check/2", item.id, item.packet.signature]).slice(0, 10);
}
