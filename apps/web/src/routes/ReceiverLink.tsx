/** For senders without a camera. Never copy a key link without a deliberate user action. */
export function ReceiverLink({ code }: { code: string }) {
  return (
    <details className="tx-copy">
      <summary>Can’t scan? Show the link</summary>
      <label className="field">
        Receiver link
        <input readOnly type="text" value={code} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <p className="subtle">Paste this into the sender’s Sealed scanner. Compare the receiver check together before sending.</p>
    </details>
  );
}
