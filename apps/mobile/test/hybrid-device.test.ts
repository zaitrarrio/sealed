import { expect, it, vi } from "vitest";
import {
  createIdentity, RelayClient, SoftwareAgreementKey, SoftwareSigningKey, toB64url,
  signHybridAssociation, verifyHybridAssociation, type HybridDeviceAssociation,
} from "@sealed/core";
import {
  ensurePublishedDevice, hybridPrekeyOpener, loadOrCreateHybridDevice, lookupContactHybrid, publishHybridIdentity,
} from "../src/lib/hybrid-store";

it("joins concurrent publications, retries network failure and retains the local device through prekey refresh", async () => {
  const signing = new SoftwareSigningKey();
  const { state } = await createIdentity({ signing, agreementPublicKey: new SoftwareAgreementKey().publicKey,
    protection: "software", label: "Device" });
  const fp = toB64url(state.fingerprint);
  const posts: unknown[] = [];
  const client = new RelayClient({ baseUrl: "https://example.invalid", identity: { fingerprint: state.fingerprint, signing },
    fetch: async (_url, init) => {
      posts.push(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)));
      return new Response("{}", { status: posts.length === 1 ? 503 : 200 });
    },
  });
  await expect(ensurePublishedDevice(client, fp)).rejects.toThrow();
  const [device, other] = await Promise.all([ensurePublishedDevice(client, fp), ensurePublishedDevice(client, fp)]);
  expect(device.public).toEqual(other.public);
  expect(posts).toHaveLength(2);
  const binding = posts[1] as HybridDeviceAssociation;
  verifyHybridAssociation(binding);
  expect(binding.hybrid_device).toEqual((await loadOrCreateHybridDevice()).public);
  expect(binding.signer).toBe(toB64url(signing.publicKey));
  expect(binding.fp).toBe(fp);
  const upload = vi.spyOn(client, "uploadHybridPrekeys").mockResolvedValue({});
  await publishHybridIdentity(client, fp);
  expect(upload.mock.calls[0]!.slice(0, 2)).toEqual([fp, device.public.id]);
  const key = upload.mock.calls[0]![2][0] as { id: string; deviceId: string };
  expect((await hybridPrekeyOpener(key.id))?.public.id).toBe(key.deviceId);
  const lookup = vi.spyOn(client, "lookupHybridDevices").mockResolvedValue({ devices: [binding] });
  expect(await lookupContactHybrid(client, state, device.public.id)).toEqual(device.public);
  const unsigned = await signHybridAssociation(fp, new SoftwareSigningKey(), device.public);
  lookup.mockResolvedValueOnce({ devices: [unsigned] });
  await expect(lookupContactHybrid(client, state, device.public.id)).rejects.toThrow();
});
