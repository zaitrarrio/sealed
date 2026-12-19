import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each(["1", "true", "invalid", ""])("blocks standard dispatch in restricted profile %s", async (value) => {
  vi.stubEnv("VITE_SEALED_MANAGED", value);
  const { MANAGED, requireStandardClient } = await import("../src/lib/managed");
  expect(MANAGED).toBe(true);
  expect(requireStandardClient).toThrow(/disabled by policy/);
});

it("keeps the explicit standard profile available", async () => {
  vi.stubEnv("VITE_SEALED_MANAGED", "0");
  const { MANAGED, requireStandardClient } = await import("../src/lib/managed");
  expect(MANAGED).toBe(false);
  expect(requireStandardClient).not.toThrow();
});

it("blocks legacy file selection and envelope construction before reading any file", async () => {
  vi.stubEnv("VITE_SEALED_MANAGED", "1");
  const files = await import("../src/lib/files");
  const { setSelection } = await import("../src/lib/selection");
  expect(() => setSelection([])).toThrow(/disabled by policy/);
  expect(() => files.toEnvelopeInputs([])).toThrow(/disabled by policy/);
  expect(() => files.fromFileList([])).toThrow(/disabled by policy/);
});
