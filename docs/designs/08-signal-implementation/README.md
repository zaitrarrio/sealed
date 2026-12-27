# Signal implementation handoff

[Read the implementation prompt](IMPLEMENT-SIGNAL.md) · [Download the complete package](Sealed-Signal-implementation.zip)

Use [Signal.html](Signal.html) as the primary design reference. Download the raw HTML and open it locally. It runs offline. Choose **Scenarios** in the toolbar to explore returning Home, first launch, inviting someone, receiving an invitation, sending files and requesting vault access. Switch people to see both sides. The monitor and phone controls change layout.

![Home, one-time sending and Personal vault on mobile](Signal-preview.png)

## Compare the designs

- [Alternative vault selector](Signal-vault-option.html) starts with a list of vaults. Select one to see its files or access requirements.
- [Welcome and onboarding](Signal-welcome.html) opens directly at first launch. This standalone study is separate from the earlier [first invitation](../07-first-invitation/) walkthrough.

The ZIP contains the primary design, prompt, editable source, test scripts, screenshots, assets and licenses. The two comparison HTML files are alongside the ZIP. Extract it and start with `Signal-handoff/README.md`. Use `Signal-handoff/IMPLEMENT-SIGNAL.md` for implementation. It references the repository at [68672e9](https://github.com/zaitrarrio/sealed/commit/68672e91b957e2a1fbf63009dad9c04e2a7db39f).

## Manage vaults

On desktop, choose **Manage vaults** below the vault list. On mobile, tap the vault name first. Try creating a Circle Vault and selecting two other custodians.

![Vault list, creation and settings](Manage-vaults.png)

Use synthetic files only. Identity, authentication, relay delivery, scanning and access decisions are simulated. The prototypes do not encrypt your files. The prompt describes proposed production work and acceptance tests.
