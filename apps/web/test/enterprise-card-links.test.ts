import { describe, expect, it } from "vitest";
import { newDevice } from "@sealed/core/enterprise/crypto";
import { card } from "../src/enterprise/workspace";
import { cardLink, reference } from "../src/enterprise/card-links";

const origin = "https://sealed-preview.example";
const id = "OxwbhZ-_".repeat(4);
const encoded = origin + "/enterprise/devices#card=" + id;
const issued = 1_800_000_000_000;
const proof = card(newDevice(), issued);

describe("preview card links", () => {
  it("accepts only the exact local entry point and an opaque 32-character reference", () => {
    expect(reference(encoded, origin)).toBe(id);
    for (const link of [encoded.replace(origin, origin + ".example"), encoded.replace("https", "http"),
      encoded.replace("/devices", "/contacts"), encoded + "?next=example", encoded.slice(0, -1),
      encoded.replace("#card", "?card"), encoded.replace("-", "/"), id]) {
      expect(() => reference(link, origin)).toThrow();
    }
  });
  it("caps the URL at the signed card's lifetime and honors shorter server expiry", () => {
    const reply = { id, expires: issued + 60_000 };
    expect(cardLink(reply, origin, proof, issued)).toEqual({ link: encoded, expires: reply.expires });
    expect(cardLink({ id, expires: issued + 1_000_000 }, origin, proof, issued).expires).toBe(issued + 900_000);
    expect(() => cardLink(reply, origin, proof, reply.expires)).toThrow();
    expect(() => cardLink(reply, origin, proof, issued - 1)).toThrow();
    expect(() => cardLink({ id, expires: "soon" }, origin, proof, issued)).toThrow();
    expect(() => cardLink({ id: "another-site", expires: reply.expires }, origin, proof, issued)).toThrow();
  });
});
