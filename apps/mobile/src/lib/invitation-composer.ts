/** React Native includes the entire SMS/mailto URI in an openURL rejection.
 * Only a fixed, channel-specific error may reach the screen or diagnostics. */
export async function openInvitationComposer(
  channel: "sms" | "email",
  message: string,
  ios: boolean,
  openURL: (url: string) => Promise<unknown>,
): Promise<void> {
  const prefix = channel === "sms"
    ? (ios ? "sms:&body=" : "sms:?body=")
    : "mailto:?subject=Pair%20in%20Sealed&body=";
  try {
    await openURL(prefix + encodeURIComponent(message));
  } catch {
    throw new Error(channel === "sms"
      ? "Could not open Messages. Copy the pairing link or use Share instead."
      : "Could not open email. Copy the pairing link or use Share instead.");
  }
}
