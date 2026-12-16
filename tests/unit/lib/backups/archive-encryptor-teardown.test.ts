// A backup that fails mid-stream has to finish failing. The encryptor used to swallow the teardown,
// so the pipeline never settled and the backup held its slot until the process restarted.

import { describe, it, expect } from "vitest";
import { PassThrough, Readable } from "stream";
import { pipeline } from "stream/promises";
import {
  createArchiveDecryptor,
  createArchiveEncryptor,
  deriveArchiveRecipient,
} from "@/lib/backups/archive-age";
import { deriveArchiveIdentity } from "@/lib/backups/archive-identity";

const KEY = "e".repeat(64);

/** Settles with the pipeline's outcome, or "hung" if it never does. */
function outcome(p: Promise<unknown>, ms = 2000): Promise<string> {
  return Promise.race([
    p.then(
      () => "ok",
      (err: Error) => `failed: ${err.message}`,
    ),
    new Promise<string>((r) => setTimeout(() => r("hung"), ms)),
  ]);
}

describe("archive encryption teardown", () => {
  it("fails the pipeline when storage stops mid-upload", async () => {
    const source = new PassThrough();
    const storage = new PassThrough();
    const run = pipeline([source, createArchiveEncryptor(await deriveArchiveRecipient(KEY)), storage]);
    source.write(Buffer.alloc(4096, 1));
    setTimeout(() => storage.destroy(new Error("upload died")), 20);

    expect(await outcome(run)).toBe("failed: upload died");
  });

  it("fails the pipeline when the producer dies after writing", async () => {
    const source = new PassThrough();
    const storage = new PassThrough();
    storage.resume();
    const run = pipeline([source, createArchiveEncryptor(await deriveArchiveRecipient(KEY)), storage]);
    source.write(Buffer.alloc(4096, 1));
    setTimeout(() => source.destroy(new Error("producer exited 1")), 20);

    expect(await outcome(run)).toBe("failed: producer exited 1");
  });

  it("fails a restore whose write side dies mid-decrypt", async () => {
    const sealed: Buffer[] = [];
    const collect = new PassThrough();
    collect.on("data", (c: Buffer) => sealed.push(c));
    await pipeline([
      Readable.from([Buffer.alloc(256 * 1024, 7)]),
      createArchiveEncryptor(await deriveArchiveRecipient(KEY)),
      collect,
    ]);

    const source = new PassThrough();
    const disk = new PassThrough();
    const run = pipeline([source, createArchiveDecryptor(deriveArchiveIdentity(KEY)), disk]);
    source.write(Buffer.concat(sealed).subarray(0, 128 * 1024));
    setTimeout(() => disk.destroy(new Error("ENOSPC")), 20);

    expect(await outcome(run)).toBe("failed: ENOSPC");
  });

  it("still round-trips a multi-chunk archive", async () => {
    const plain = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < plain.length; i++) plain[i] = i % 251;
    const out: Buffer[] = [];
    const sink = new PassThrough();
    sink.on("data", (c: Buffer) => out.push(c));

    await pipeline([
      Readable.from([plain.subarray(0, 1e6), plain.subarray(1e6, 2e6), plain.subarray(2e6)]),
      createArchiveEncryptor(await deriveArchiveRecipient(KEY)),
      createArchiveDecryptor(deriveArchiveIdentity(KEY)),
      sink,
    ]);

    expect(Buffer.concat(out).equals(plain)).toBe(true);
  });
});
