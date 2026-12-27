# Sealed design archive

Start with the [Signal implementation handoff](08-signal-implementation/). It includes the [implementation prompt](08-signal-implementation/IMPLEMENT-SIGNAL.md), [interactive prototype](08-signal-implementation/Signal.html) and [full package](08-signal-implementation/Sealed-Signal-implementation.zip). On GitHub, download the raw HTML and open it locally. Use the toolbar to switch between desktop and phone.

![Signal Home, Send and Vaults](08-signal-implementation/Signal-preview.png)

## Choose a walkthrough

The studies are listed newest first. Each ZIP includes the original interactive file, images, editable source, build instructions, tests and third-party licenses.

| Study | What to try | Screens | Files |
| --- | --- | --- | --- |
| **08 · Signal implementation** | Try all six scenarios and compare vault layouts. | [Designs](08-signal-implementation/) · [Vault management](08-signal-implementation/Manage-vaults.png) | [Prompt](08-signal-implementation/IMPLEMENT-SIGNAL.md) · [ZIP](08-signal-implementation/Sealed-Signal-implementation.zip) |
| **07 · First invitation** | Open Jordan’s message as Riley. Try a browser passkey or the iPhone installation with Face ID. Pause and resume setup, then accept and confirm the pairing. | [Mobile](07-first-invitation/Signal-Face-ID-mobile.jpg) · [Desktop](07-first-invitation/Signal-passkey-desktop.jpg) | [HTML](07-first-invitation/Signal-welcome.html) · [ZIP](07-first-invitation/Signal-welcome-package.zip) |
| **06 · Shared invitations** | Share a link or QR image by text or email without knowing a Sealed address. Review the invitation on the receiving device and exchange files. | [Mobile](06-shared-invitations/Invitation-text-mobile.jpg) · [Desktop](06-shared-invitations/Invitation-email-desktop.jpg) | [HTML](06-shared-invitations/Signal-invite.html) · [ZIP](06-shared-invitations/Signal-invite-package.zip) |
| **05 · Relay pairing** | Invite an existing Sealed user by address. Switch between Jordan and Riley to accept through the inbox and send a reply. | [Mobile](05-relay-pairing/Relay-mobile.jpg) · [Desktop](05-relay-pairing/Relay-desktop.jpg) | [HTML](05-relay-pairing/Signal-relay.html) · [ZIP](05-relay-pairing/Signal-relay-package.zip) |
| **04 · One-time transfer** | Send a file to someone outside Contacts. Follow the transfer code from the sender’s message through pickup and approval. | [Mobile](04-one-time-transfer/Transfer-mobile.jpg) · [Desktop](04-one-time-transfer/Transfer-desktop.jpg) | [HTML](04-one-time-transfer/Signal-transfer.html) · [ZIP](04-one-time-transfer/Signal-transfer-package.zip) |
| **03 · Vault access** | Browse Data Vault as Jordan, request access, approve from Maya’s inbox, then open the protected folders and files. | [Mobile](03-vault-access/Signal-mobile.jpg) · [Desktop](03-vault-access/Signal-desktop.jpg) | [HTML](03-vault-access/Signal.html) · [ZIP](03-vault-access/Signal-package.zip) |
| **02 · Vault workflows** | Compare Signal’s guided decisions, Dispatch’s review queue and Folio’s status board. Explore approvals, renewal, legal hold and receipts. | [Comparison](02-vault-workflows/Sealed-comparison-v2.jpg) · [Mobile](02-vault-workflows/Signal-mobile.jpg) · [Desktop](02-vault-workflows/Signal-desktop.jpg) | [HTML](02-vault-workflows/Sealed-v2.html) · [ZIP](02-vault-workflows/Sealed-designs-v2.zip) |
| **01 · Initial concepts** | Compare starting from a transfer in Signal, the inbox in Dispatch and the vault library in Folio. | [Comparison](01-concepts/Comparison.jpg) | [HTML](01-concepts/Sealed.html) · [ZIP](01-concepts/Sealed-designs.zip) |

## How the demos work

Use the names in the Signal toolbar to switch people. A one-time transfer code lets an unpaired recipient request a delivery. During pairing, the participants compare a separate number once. Paired contacts can exchange files directly without transfer codes.

Use synthetic files only. The demos simulate authentication, installation, Relay messages, approvals and delivery. They do not provide secure storage or real encryption. Some flows are design proposals and may differ from the shipping clients.

## Source and verification

Extract a single ZIP in its own directory and follow the README in the source folder. Keep each version separate because studies 02 and 03 use the same image filenames for different screens. Additional screenshot generators are in [studio](01-concepts/studio/) and [revision](02-vault-workflows/revision/). The [sample PDF generator](04-one-time-transfer/transfer/sample.py) recreates the example field brief.

To verify the original HTML files, images and packages against [SHA256SUMS](SHA256SUMS), run this from the repository root.

```sh
cd docs/designs
sha256sum -c SHA256SUMS
```
