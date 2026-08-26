import { base64ToBytes } from '@desk/domain';
import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';

export type SerializedTransactionKind = 'legacy' | 'versioned';

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isNonZeroSignature(signature: Uint8Array | null | undefined): boolean {
  return signature !== null && signature !== undefined && signature.some((byte) => byte !== 0);
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

async function verifyEd25519(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is unavailable for wallet signature verification');
  const key = await subtle.importKey('raw', ownedBuffer(publicKey), { name: 'Ed25519' }, false, [
    'verify',
  ]);
  return subtle.verify({ name: 'Ed25519' }, key, ownedBuffer(signature), ownedBuffer(message));
}

/**
 * Wallets may only add signatures. Changing the compiled message would change
 * the reviewed programs, accounts, blockhash, or economic data and is rejected.
 */
export function assertWalletPreservedTransaction(input: {
  unsignedTransaction: Uint8Array;
  signedTransaction: Uint8Array;
  kind: SerializedTransactionKind;
  expectedSigner: string;
}): void {
  if (input.kind === 'versioned') {
    const unsigned = VersionedTransaction.deserialize(input.unsignedTransaction);
    const signed = VersionedTransaction.deserialize(input.signedTransaction);
    if (!equalBytes(unsigned.message.serialize(), signed.message.serialize())) {
      throw new Error('Wallet changed the reviewed transaction message');
    }

    const requiredSignerCount = signed.message.header.numRequiredSignatures;
    const signerIndex = signed.message.staticAccountKeys
      .slice(0, requiredSignerCount)
      .findIndex((key) => key.toBase58() === input.expectedSigner);
    if (signerIndex < 0) throw new Error('Connected account is not a required transaction signer');
    if (!isNonZeroSignature(signed.signatures[signerIndex])) {
      throw new Error('Wallet did not add the expected transaction signature');
    }
    if (
      signed.signatures.some(
        (signature, index) =>
          index !== signerIndex &&
          !equalBytes(signature, unsigned.signatures[index] ?? new Uint8Array()),
      )
    ) {
      throw new Error('Wallet changed a non-reviewed transaction signature');
    }
    return;
  }

  const unsigned = Transaction.from(input.unsignedTransaction);
  const signed = Transaction.from(input.signedTransaction);
  if (!equalBytes(unsigned.serializeMessage(), signed.serializeMessage())) {
    throw new Error('Wallet changed the reviewed transaction message');
  }
  const expectedSignature = signed.signatures.find(
    ({ publicKey }) => publicKey.toBase58() === input.expectedSigner,
  );
  if (!expectedSignature) throw new Error('Connected account is not a required transaction signer');
  if (!isNonZeroSignature(expectedSignature.signature ?? undefined)) {
    throw new Error('Wallet did not add the expected transaction signature');
  }
  const unsignedBySigner = new Map(
    unsigned.signatures.map(
      ({ publicKey, signature }) => [publicKey.toBase58(), signature] as const,
    ),
  );
  if (
    signed.signatures.some(({ publicKey, signature }) => {
      if (publicKey.toBase58() === input.expectedSigner) return false;
      const previous = unsignedBySigner.get(publicKey.toBase58());
      if (previous === null || previous === undefined) {
        return signature !== null && signature !== undefined;
      }
      return signature === null || signature === undefined || !equalBytes(signature, previous);
    })
  ) {
    throw new Error('Wallet changed a non-reviewed transaction signature');
  }
}

/**
 * Future trusted-origin wallet results still require cryptographic
 * authentication; non-zero bytes are insufficient. Persistent page postMessage
 * signing is forbidden, but the expected wallet signature is reverified in
 * extension world regardless of transport.
 */
export async function assertWalletSignatureAuthentic(input: {
  signedTransaction: Uint8Array;
  kind: SerializedTransactionKind;
  expectedSigner: string;
}): Promise<void> {
  if (input.kind === 'versioned') {
    const signed = VersionedTransaction.deserialize(input.signedTransaction);
    const requiredSignerCount = signed.message.header.numRequiredSignatures;
    const signerIndex = signed.message.staticAccountKeys
      .slice(0, requiredSignerCount)
      .findIndex((key) => key.toBase58() === input.expectedSigner);
    if (signerIndex < 0) throw new Error('Connected account is not a required transaction signer');
    const signature = signed.signatures[signerIndex];
    const publicKey = signed.message.staticAccountKeys[signerIndex];
    if (!signature || !publicKey || !isNonZeroSignature(signature)) {
      throw new Error('Wallet did not add the expected transaction signature');
    }
    if (!(await verifyEd25519(publicKey.toBytes(), signature, signed.message.serialize()))) {
      throw new Error('Wallet returned an invalid transaction signature');
    }
    return;
  }

  const signed = Transaction.from(input.signedTransaction);
  const expectedSignature = signed.signatures.find(
    ({ publicKey }) => publicKey.toBase58() === input.expectedSigner,
  );
  if (!expectedSignature?.signature) {
    throw new Error('Wallet did not add the expected transaction signature');
  }
  if (
    !(await verifyEd25519(
      expectedSignature.publicKey.toBytes(),
      expectedSignature.signature,
      signed.serializeMessage(),
    ))
  ) {
    throw new Error('Wallet returned an invalid transaction signature');
  }
}

/**
 * Authenticates control of an already reviewed public key. The address itself
 * must come from extension UI review; MAIN-world wallet discovery is not an
 * identity or authorization boundary.
 */
export async function assertWalletMessageSignatureAuthentic(input: {
  expectedMessage: Uint8Array;
  signedMessageBase64: string;
  signatureBase64: string;
  expectedSigner: string;
}): Promise<void> {
  const signedMessage = base64ToBytes(input.signedMessageBase64);
  if (!equalBytes(input.expectedMessage, signedMessage)) {
    throw new Error('Wallet changed the reviewed confirmation message');
  }
  const signature = base64ToBytes(input.signatureBase64);
  if (signature.length !== 64) throw new Error('Wallet returned an invalid message signature');
  const publicKey = new PublicKey(input.expectedSigner);
  if (!(await verifyEd25519(publicKey.toBytes(), signature, input.expectedMessage))) {
    throw new Error('Wallet returned an invalid message signature');
  }
}
