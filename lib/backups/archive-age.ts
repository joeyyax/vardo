// Archive encryption in the age format (https://age-encryption.org), so any age client opens an archive:
//
//   vardo backup key > key.txt
//   age -d -i key.txt archive.tar.gz.age | tar -xz
//
// The identity is derived from ENCRYPTION_MASTER_KEY, so the key an operator already escrows is the only secret.
// The identity opens archives only; it can't recover the master key, which also protects env vars.

import { createReadStream, createWriteStream } from "fs";
import { open } from "fs/promises";
import { Duplex } from "stream";
import { ReadableStream, TransformStream, type ReadableStreamDefaultReader, type WritableStream } from "stream/web";
import { pipeline } from "stream/promises";
import { Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import { deriveArchiveIdentity } from "./archive-identity";

/** First line of every binary age file. */
const AGE_MAGIC = Buffer.from("age-encryption.org/v1\n", "ascii");
/** First bytes of an archive in the retired in-house format. */
const LEGACY_MAGIC = Buffer.from("VARDOENC", "ascii");

/** age's error when no identity opens the file. */
const NO_MATCH = "no identity matched";

export class ArchiveDecryptError extends Error {
  /** True when the key doesn't open the archive; false when the archive is damaged or unreadable. */
  readonly wrongKey: boolean;

  constructor(message: string, wrongKey = false) {
    super(message);
    this.name = "ArchiveDecryptError";
    this.wrongKey = wrongKey;
  }
}

/** The public age recipient (`age1...`) for the master key's identity. Keep it private: anyone holding it can write archives that restore. */
export function deriveArchiveRecipient(masterKey: string): Promise<string> {
  return identityToRecipient(deriveArchiveIdentity(masterKey));
}

/**
 * A stream that encrypts what is written to it to `recipient`.
 * Built on web streams end to end so destroying it cancels both sides. The earlier async-generator
 * version never finished tearing down once data was in flight, so a backup that failed mid-stream hung
 * forever and held its backup slot until a restart.
 */
export function createArchiveEncryptor(recipient: string): Duplex {
  const plain = new TransformStream<Uint8Array, Uint8Array>();
  const encrypted = (async () => {
    const encrypter = new Encrypter();
    encrypter.addRecipient(recipient);
    // age takes and returns the DOM stream types; at runtime they are these same streams.
    const out = await encrypter.encrypt(plain.readable as never);
    return (out as unknown as ReadableStream<Uint8Array>).getReader();
  })();
  // Reported through the readable side; this only keeps it from going unhandled first.
  encrypted.catch(() => {});
  return webDuplex(plain.writable, encrypted);
}

/** A stream that decrypts an age archive. Fails if the identity doesn't match or any byte was altered. */
export function createArchiveDecryptor(identity: string): Duplex {
  const sealed = new TransformStream<Uint8Array, Uint8Array>();
  const opened = (async () => {
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    const out = await decrypter.decrypt(sealed.readable as never);
    return (out as unknown as ReadableStream<Uint8Array>).getReader();
  })();
  opened.catch(() => {});

  return webDuplex(sealed.writable, opened, (err) => {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof ArchiveDecryptError) return err;
    if (message.includes(NO_MATCH)) return new ArchiveDecryptError("This key doesn't open the archive.", true);
    return new ArchiveDecryptError(`The archive is damaged and can't be decrypted: ${message}`);
  });
}

/**
 * A Node duplex over web streams: writes go to `writable`, reads come from `output` once it resolves.
 * Destroying it cancels both sides, so a pipeline that fails mid-stream settles.
 */
function webDuplex(
  writable: WritableStream<Uint8Array>,
  output: Promise<ReadableStreamDefaultReader<Uint8Array>>,
  mapError: (err: unknown) => unknown = (err) => err,
): Duplex {
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await (await output).read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        throw mapError(err);
      }
    },
    async cancel(reason) {
      await (await output).cancel(reason);
    },
  });
  return Duplex.fromWeb({ readable, writable });
}

/** Whether a file is an age archive or plaintext. Throws for the retired format, which nothing can read. */
export async function readArchiveKind(path: string): Promise<"age" | "plain"> {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(AGE_MAGIC.length);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const bytes = head.subarray(0, bytesRead);
    if (bytes.equals(AGE_MAGIC)) return "age";
    if (bytes.subarray(0, LEGACY_MAGIC.length).equals(LEGACY_MAGIC)) {
      throw new ArchiveDecryptError("This archive uses a retired encryption format and can't be restored. Delete it.");
    }
    return "plain";
  } finally {
    await file.close();
  }
}

export async function decryptArchiveFile(inPath: string, outPath: string, masterKey: string | undefined): Promise<void> {
  if (!masterKey) throw new ArchiveDecryptError("ENCRYPTION_MASTER_KEY is not set");
  await pipeline(createReadStream(inPath), createArchiveDecryptor(deriveArchiveIdentity(masterKey)), createWriteStream(outPath));
}
