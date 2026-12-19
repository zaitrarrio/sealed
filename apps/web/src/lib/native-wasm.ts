/**
 * URL of the native grid decoder module (ADR-0023), resolved by Vite from @sealed/core's package exports and
 * emitted as an asset. Built by `task core:build`; when the file is absent the import still resolves to a
 * URL that 404s, and the workers fall back to the JavaScript decoder.
 */
// eslint-disable-next-line import/no-unresolved
import url from "@sealed/core/wasm/sealed_facet.wasm?url";

export const nativeWasmUrl: string = url;

let probe: Promise<ArrayBuffer | null> | null = null;

/**
 * Keep the module bytes after the capability check so a receiver offering grid tier 1 can start
 * its worker without a second network request. The worker receives a clone of the buffer.
 */
export function verifiedDecoderBytes(): Promise<ArrayBuffer | null> {
  probe ??= (async () => {
    try {
      if (typeof WebAssembly !== "object") return null;
      const res = await fetch(nativeWasmUrl);
      if (!res.ok) return null;
      const bytes = await res.arrayBuffer();
      const { loadNativeDecoder } = await import("@sealed/core");
      await loadNativeDecoder(bytes);
      return bytes;
    } catch {
      return null;
    }
  })();
  return probe;
}
