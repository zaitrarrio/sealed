/**
 * The native grid decoder on this phone (ADR-0023), when the Rust library was built into the app
 * (modules/sealed-facet). Camera frames reach it raw (BGRA on iOS, RGBA/RGB on Android), so no JavaScript pixel
 * conversion happens on the native path.
 */
import type { GridFrameDecoder } from "@sealed/core";
import { createNativeFacetDecoder, nativeFacetAvailable } from "../../modules/sealed-facet";

export { nativeFacetAvailable };
export { nativeFormat } from "./frame-convert";

export function createGridDecoder(tiers: readonly number[]): GridFrameDecoder | null {
  return createNativeFacetDecoder(tiers);
}
