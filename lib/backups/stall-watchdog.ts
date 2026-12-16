// Fails an archive stream that stops moving, so a hung producer or upload frees its slot.

import { Transform } from "stream";

/** How long an archive may go without a byte before it's treated as hung. */
export const ARCHIVE_STALL_MS = 15 * 60_000;

export class ArchiveStalledError extends Error {
  constructor(idleMs: number) {
    super(`no data moved for ${Math.round(idleMs / 60_000)} min, so the backup was stopped as hung`);
    this.name = "ArchiveStalledError";
  }
}

/**
 * A pass-through stage that calls `onStall` once no chunk has passed for `idleMs`.
 * The clock starts at creation, so a producer that never writes trips it too.
 * Upload backpressure stops chunks as well, so a stuck upload trips it the same way.
 * It keeps running after the last chunk, covering the upload's finish, until `stop()`.
 */
export function createStallWatchdog(
  idleMs: number,
  onStall: (err: ArchiveStalledError) => void,
): Transform & { stop: () => void } {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const arm = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      stopped = true;
      onStall(new ArchiveStalledError(idleMs));
    }, idleMs);
  };

  const stage = new Transform({
    transform(chunk, _enc, cb) {
      arm();
      cb(null, chunk);
    },
  }) as Transform & { stop: () => void };

  stage.stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  arm();
  return stage;
}
