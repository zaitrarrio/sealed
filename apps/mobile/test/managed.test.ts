import { afterEach, expect, it, vi } from "vitest";

vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-file-system", () => ({}));
vi.mock("@sealed/core", () => ({}));
vi.mock("../src/lib/config", () => ({}));
vi.mock("../src/lib/code-stash", () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each(["1", "true", "invalid", ""])("blocks standard dispatch in restricted profile %s", async (value) => {
  vi.stubEnv("EXPO_PUBLIC_SEALED_MANAGED", value);
  const { MANAGED, requireStandardClient } = await import("../src/lib/managed");
  expect(MANAGED).toBe(true);
  expect(requireStandardClient).toThrow(/disabled by policy/);
});

it("keeps the explicit standard profile available", async () => {
  vi.stubEnv("EXPO_PUBLIC_SEALED_MANAGED", "0");
  const { MANAGED, requireStandardClient } = await import("../src/lib/managed");
  expect(MANAGED).toBe(false);
  expect(requireStandardClient).not.toThrow();
});

it("rejects deep links both at launch and when resumed, before parsing or stashing codes", async () => {
  vi.stubEnv("EXPO_PUBLIC_SEALED_MANAGED", "1");
  const { redirectSystemPath } = await import("../app/+native-intent");
  for (const initial of [true, false]) {
    for (const path of ["/send", "/public-broadcast", "/acoustic/broadcast", "/broadcast", "/share", "/inbox", "https://example.org/k#key"]) {
      expect(redirectSystemPath({ path, initial })).toBe("/");
    }
  }
});

it("blocks legacy file selection and envelope construction before reading any file", async () => {
  vi.stubEnv("EXPO_PUBLIC_SEALED_MANAGED", "1");
  const files = await import("../src/lib/files");
  const { setSelection } = await import("../src/lib/selection");
  expect(() => setSelection([])).toThrow(/disabled by policy/);
  expect(() => files.toEnvelopeInputs([])).toThrow(/disabled by policy/);
  await expect(files.pickDocuments()).rejects.toThrow(/disabled by policy/);
  await expect(files.pickPhotos()).rejects.toThrow(/disabled by policy/);
});
