import { Keypair, MuxedAccount, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";

/**
 * True when the transaction's source account signed it for the network the
 * transaction was decoded with.
 *
 * `TransactionBuilder.fromXDR` accepts any passphrase without complaint; the
 * passphrase only changes the hash. A transaction signed for another network
 * therefore decodes fine but its source signature does not verify against the
 * configured network's hash.
 *
 * shortcut: only the source account's own key is checked, so a source whose
 * master key is disabled (multisig-only) is rejected; verify against the
 * account's signer list if such payers need support.
 */
export function isSignedForNetwork(tx: Transaction | FeeBumpTransaction): boolean {
  const source = "feeSource" in tx ? tx.feeSource : tx.source;
  let signer: Keypair;
  try {
    const accountId = source.startsWith("M")
      ? MuxedAccount.fromAddress(source, "0").baseAccount().accountId()
      : source;
    signer = Keypair.fromPublicKey(accountId);
  } catch {
    return false; // malformed source
  }
  const hash = tx.hash();
  return tx.signatures.some((signature) => {
    try {
      return signer.verify(hash, signature.signature());
    } catch {
      return false;
    }
  });
}
