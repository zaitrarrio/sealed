/**
 * The app stays portrait. A visible pairing code releases that lock so the phone can be turned
 * toward the other person and the code stays upright.
 *
 * The native module is loaded on demand. A binary built before it was added keeps the portrait
 * lock from its manifest and simply cannot rotate yet.
 */
import { useEffect } from "react";
import type * as ScreenOrientation from "expo-screen-orientation";

type OrientationApi = typeof ScreenOrientation;

let holders = 0;
let generation = 0;

async function load(): Promise<OrientationApi | null> {
  try {
    return await import("expo-screen-orientation");
  } catch {
    return null;
  }
}

async function sync(): Promise<void> {
  const ticket = ++generation;
  const free = holders > 0;
  const api = await load();
  if (!api || ticket !== generation) return;
  let lock = api.OrientationLock.PORTRAIT_UP;
  if (free) {
    let all = false;
    try {
      all = await api.supportsOrientationLockAsync(api.OrientationLock.ALL);
    } catch {
      all = false;
    }
    if (ticket !== generation) return;
    // ALL includes upside-down. Phones that cannot do that fall back to every orientation they allow.
    lock = all ? api.OrientationLock.ALL : api.OrientationLock.DEFAULT;
  }
  if (ticket !== generation) return;
  try {
    await api.lockAsync(lock);
  } catch {
    // The system can refuse a lock, for example a resizable iPad window.
  }
}

/** Hold portrait for the rest of the app. A pairing code on screen wins over this. */
export function usePortraitLock(): void {
  useEffect(() => {
    void sync();
  }, []);
}

/** While mounted, the device may rotate to any orientation it supports. */
export function useFreeOrientation(): void {
  useEffect(() => {
    holders += 1;
    void sync();
    return () => {
      holders -= 1;
      void sync();
    };
  }, []);
}
