# Dialog accessibility (purchase modals)

`BuyTokenModal` and `ServiceRequestModal` share `useDialogA11y`
(`web/src/app/agents/[id]/components/useDialogA11y.ts`).

| Behaviour | Detail |
| --- | --- |
| Semantics | `role="dialog"`, `aria-modal="true"`, `aria-labelledby` pointing at the modal title |
| Escape | Closes the dialog only when closable. `ServiceRequestModal`: not while `serviceStatus === "paying"`. `BuyTokenModal`: not while `buyStatus === "buying"`. |
| Focus on open | `BuyTokenModal`: the amount input. `ServiceRequestModal`: the first focusable control. |
| Focus containment | Tab and Shift+Tab wrap inside the dialog. |
| Focus return | On unmount, focus returns to the control that was focused when the dialog opened. |
| Close button | Labelled "Close dialog" for assistive technology. |

Open the modal from a real focusable control (for example a `<button>`) so focus can be restored.
Payment, USDC accounting and Stellar network handling are unchanged.
