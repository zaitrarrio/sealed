/** Rollback pauses new private writes. Readers of existing files stay available. */
const flag = process.env.EXPO_PUBLIC_SIGNAL_HYBRID_WRITES;
export const HYBRID_WRITES = flag !== "0" && flag !== "false";

export function requireHybridWrites(): void {
  if (!HYBRID_WRITES) throw new Error("New private transfers are paused. Existing files remain readable.");
}
