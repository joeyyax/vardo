# Incremental backups (proposal)

Status: proposal. Nothing here is built.

Add a second backup engine that stores only what changed since the last run, deduplicated and encrypted, so an app can snapshot every 5 minutes and browse back in time. It runs on [restic](https://restic.net), one repository per app on the existing backup target. Full archives stay as they are and stay the default.

## Why

Today a backup job writes each volume as a full `.tar.gz.age` (or `.dump.gz.age`) to the target on a cron, nightly by default. The restore drill loop re-checks each volume's newest archive within 7 days, and GFS retention prunes the rest. That's right for nightly but can't go much faster: every run uploads the whole volume.

The case that prompted this: an app whose data volume is about 106 MB, mostly rebuildable builds and images, wants a 5-minute history of a 3 MB SQLite database and a little JSON state. Full archives at that cadence are about 30 GB a day. The app built its own snapshotter instead. Vardo should cover it.

## Engine: restic

| | restic | kopia |
| --- | --- | --- |
| S3 / R2 backend | Native S3, works with R2 via endpoint | Native S3, works with R2 |
| Client-side encryption | AES-256-CTR + Poly1305, keyed by repo password | AES-256-GCM or ChaCha20, keyed by repo password |
| Chunking / dedupe | Content-defined (Rabin), ~1 MiB average chunks, zstd compression | Content-defined (Buzhash), configurable, zstd and others |
| Prune cost | Heavy: exclusive lock, repacks partly used packs; tunable with `--max-unused` and `--max-repack-size` | Lighter: incremental maintenance, but one host must own it |
| Restore speed | Good since 0.17 (parallel, in-place `--overwrite`/`--delete`) | Good, slightly faster on large trees |
| Distribution | Single static Go binary, official image | Single static Go binary, official image |
| License | BSD-2-Clause | Apache-2.0 |
| Integration surface | Stateless CLI with `--json` on every command | CLI plus repo-stored policies, a config file and an optional server |

Pick restic. Both would work. restic wins on fit: a stateless CLI whose every command speaks JSON is the same shape as how Vardo drives `tar`, `pg_dump` and `age` today, its repo format is documented and stable, and `restic check --read-data-subset` gives the drill loop a cheap verify. kopia's policy and maintenance state living in the repo would duplicate what Vardo already keeps in Postgres. restic's weak spot is prune, which this design runs nightly only.

Requires restic 0.17 or later for `--skip-if-unchanged`, `--stdin-from-command` and the faster restore.

### How it runs

- In a throwaway container like today's `alpine` helper: the official `restic/restic` image, pinned by digest, the volume mounted read-only at `/data`.
- A named cache volume (`vardo-restic-cache`) on every run. Without it each run downloads the repo index again, which multiplies R2 reads.
- A fixed `--host vardo` and fixed paths, so restic finds the parent snapshot and only reads files whose size or mtime changed.
- Repo password derived from `ENCRYPTION_MASTER_KEY` with HKDF and a per-app info string, the way [archive-identity.ts](../lib/backups/archive-identity.ts) derives the age key. `vardo backup key --restic <app>` prints it so stock restic opens the repo without Vardo, matching the age story in [Disaster recovery](disaster-recovery.md).

### Coexisting with full archives

- `backup_job.engine`: `archive` (today, the default) or `restic`. A job is one or the other.
- An app can have both: the nightly archive job keeps running as belt and braces, and a separate restic job adds the 5-minute history. Different format, different code path, so one bug doesn't take out both.
- No migration. Opting an app in starts a new repo; the first run uploads everything, later runs upload changes.
- Retiring the nightly archive for an app is a later, per-app call once restic drills have passed for some weeks.

## One repo per app

`<target prefix>/restic/<appId>/`, one repo per app, covering every volume and dump the job selects for it.

| | Per app | Shared repo with tags |
| --- | --- | --- |
| Dedupe | Within the app only | Across apps; little gain, since apps rarely share data |
| Blast radius | A corrupt index or bad prune hits one app | Hits every app |
| Locks | Prune blocks one app's backups | Prune blocks every app's backups |
| Keys | One derived password per app; printing one opens one app | One password opens everything |
| Deleting an app | Delete the prefix | `forget --tag` then a prune |
| R2 list calls | More repos, each small | One big index |

Per app costs a little dedupe and buys isolation, which matters more at a 5-minute cadence.

## Consistency: hooks and exclusions

A file copy of a live database can be torn. Each volume needs one of these before restic reads it.

| Source | What Vardo does |
| --- | --- |
| SQLite | Online backup API: `sqlite3 <db> ".backup <staging>/<name>"` in a helper container mounting the same volume, then back up the copy and skip the live `db`, `-wal` and `-shm`. Uses `.backup`, not `VACUUM INTO`, which rewrites page order and defeats dedupe. |
| Postgres, MySQL, MariaDB, Mongo | The existing [dump-spec.ts](../lib/backups/dump-spec.ts) dump, uncompressed (gzip destroys dedupe), piped to `restic backup --stdin --stdin-filename <service>.sql`. A producer that exits non-zero fails the run and Vardo forgets the snapshot it made. |
| Anything else | A declared pre-backup command, run with `docker exec` in the service's current slot container. |
| Plain files | Nothing; restic reads the volume as is. |

Declared with compose labels on the service, so they travel with the repo:

```yaml
services:
  app:
    labels:
      vardo.backup.sqlite: /data/app.db
      vardo.backup.pre: "node scripts/flush-state.js"
      vardo.backup.exclude: /data/builds,/data/images
```

- `vardo.backup.sqlite`: one or more database paths, comma-separated.
- `vardo.backup.pre`: a command with a timeout (60 seconds by default). Non-zero exit fails the run.
- `vardo.backup.exclude`: container paths, mapped to volume-relative patterns through the service's mounts and written to `volume.backupExcludePatterns` on deploy. Both engines honor them. The UI still edits patterns per volume, and a label wins on the next deploy.

Postgres dumps every 5 minutes only suit small databases. The UI warns when a dump takes more than half the interval. Real point-in-time Postgres needs WAL archiving, which is out of scope.

Restore keeps the live copies of excluded paths, as archive restores do today with `excludedPaths`.

## Schedules, skipping and locking

- Schedules go down to every 5 minutes for restic jobs. Archive jobs keep their current floor.
- `restic backup --skip-if-unchanged`: an unchanged volume writes no snapshot, and the run records a check, not a backup row.
- Vardo's job claim ([job-claim.ts](../lib/backups/job-claim.ts)) already keeps one run of a job at a time. A run still due when the last is going is skipped, not queued.
- Restic jobs take a light lane in the backup slot limit, so a 5-minute job never waits behind a nightly archive of a large volume.
- restic's own repo locks guard against prune. Backups take a shared lock and pass `--retry-lock 2m`; prune takes the exclusive one. Per-app repos keep that contention inside one app.
- Self-deploy drain and the worker's SIGTERM drain cover restic runs the same way as archives.

## Retention

restic's `forget` flags map onto the existing `keep*` columns, plus one new one:

```
--keep-within 24h --keep-daily 7 --keep-weekly 1 --keep-monthly 1
```

- New `backup_job.keep_within` (a duration like `24h`). `keepLast`, `keepHourly`, `keepDaily`, `keepWeekly`, `keepMonthly` and `keepYearly` pass through as they are.
- Default for a restic job: the line above.
- The job form gets one "Keep everything from the last" field above the existing GFS fields, and the retention summary reads it out: "Every snapshot for 24 hours, then one a day for 7 days, …".
- `forget` is cheap (it deletes small snapshot files) and runs hourly per repo.
- `prune` is heavy and runs nightly per repo, in the org's nightly window, with `--max-unused 10%`. A repo with nothing forgotten since its last prune skips it.

## Restore

- **Timeline.** The app's Backups tab lists snapshots by time, collapsed by hour and day past the last few hours, with the bytes each added.
- **Browse.** `restic ls --json <snapshot>` lists the tree; the UI shows it as a file browser per volume.
- **One file.** `restic dump <snapshot> <path>` streams it through the server as a download, as archive downloads decrypt on the server today.
- **Whole volume, in place.** The existing flow in [engine.ts](../lib/backups/engine.ts) (`restoreFilesWithSnapshot`): quiesce the containers, copy the current data aside, `restic restore --target` into the volume with `--delete`, put the copy back on failure. Dumps replay through the existing restore commands.
- **Into a new volume.** Restore to a fresh volume and leave the app untouched, for diffing or pulling one record out.
- **Into a preview.** Restore to a new volume and start a preview environment mounted on it, to look at the app as it was.

### Restore drills

The drill loop keeps its rotation in [drill-schedule.ts](../lib/backups/drill-schedule.ts). For a restic repo, a drill:

1. Runs `restic check --read-data-subset=n/7`, so each week reads every pack once.
2. Restores the newest snapshot to a scratch volume and runs the checks archives get today: `SQLITE_CHECK` for SQLite copies, a scratch database for dumps.

The result lands on the snapshot row as `verifiedAt` / `verifyOutcome`, and the restore-test badge reads it.

## Data model

- `backup_job.engine` (`archive` | `restic`) and `backup_job.keep_within`.
- `backup_repo`: one row per app and target, with its path, `initializedAt`, `lastCheckAt`, `lastPruneAt`, `status` (`ok`, `locked`, `damaged`) and stored bytes.
- `backup` rows for restic snapshots: `strategy = 'restic'`, `storagePath` = repo path, a new `snapshot_id`, and `sizeBytes` = restic's `data_added`. Rows are deleted when `forget` drops their snapshot, synced from `restic snapshots --json`.
- Skipped runs update `backup_job.lastRunAt` and write no row, so the overdue check still sees the job running.

## Costs

Rough figures for the example app, at R2 list prices (check before relying on them): storage $0.015/GB-month, Class A $4.50 per million, Class B $0.36 per million, deletes free, with 10 GB, 1M Class A and 10M Class B free each month.

**Storage.** A small change to a 3 MB SQLite file rewrites one or two ~1 MiB chunks, about 1 MB a run before compression. 288 runs a day is at most ~300 MB held for the last 24 hours, plus a few MB per daily, weekly and monthly keeper. Well under 1 GB, against ~30 GB a day for full archives.

**Operations, per run:**

| | Class A | Class B |
| --- | --- | --- |
| Changed: lock, pack, index, snapshot, listings | ~8 | ~2 |
| Unchanged (`--skip-if-unchanged`): lock and listings | ~5 | ~2 |

At 288 runs a day that's 45,000 to 70,000 Class A a month per app, about $0.30 past the free tier. About 15 apps on a 5-minute schedule fit in the free tier. Class B is noise. Nightly prune and weekly drills add a few hundred operations each.

Use R2 Standard, not Infrequent Access: prune deletes before the minimum storage duration and drills read data back.

Worker memory: restic's memory grows with the index, which stays small for a per-app repo. Cap the helper container at 256 MiB and count it as a light slot.

## Failure modes

| Failure | What happens | What the UI shows |
| --- | --- | --- |
| Run fails (hook, dump, network) | Next run retries. Alert on the first failure and on recovery, not every 5 minutes. | Job row red with the last log line; snapshot timeline shows the gap. |
| Job overdue | Overdue after 2 intervals or 1 hour, whichever is longer, so a 5-minute job doesn't page on one slow run. | The existing overdue badge. |
| Stale lock (process died) | restic treats a lock as stale after 30 minutes without refresh. Vardo runs `restic unlock` when a run hits a lock and Vardo's own lease shows no holder, and before every prune. | "Repo locked" with who holds it, while it lasts. |
| Prune or check finds damage | Status goes `damaged`. Forget and prune stop; backups keep writing. `restic repair index` and `repair snapshots` run on demand from the UI. If repair fails, start a fresh repo beside the old one and keep the old one read-only. | Repo card red with the `check` output and a repair button. |
| Key lost | Same as archives: no master key, no repos. The nightly archive doesn't help here either. Escrow is the only fix. | Key ID card on the backups page, unchanged. |
| Target unreachable | Runs fail and alert as above. Nothing is lost locally. | Target card shows the error. |
| App deleted | Repo kept, as archive history is today, until deleted from the backups page. | Listed under deleted apps. |

## Rollout

Each step ships on its own and is useful alone.

1. **Engine plumbing.** Pinned image, derived per-app password, repo init, cache volume, `vardo backup key --restic`. A "Snapshot now" button for one app; rows in history. No schedule.
2. **Schedules.** `engine` on jobs, a 5-minute floor, `--skip-if-unchanged`, the light lane, deduplicated alerts and the overdue rule.
3. **Retention.** `keep_within`, hourly forget, nightly prune, the form field and summary.
4. **Restore.** Timeline, browse, single-file download, whole-volume restore in place.
5. **Hooks.** `vardo.backup.sqlite`, `vardo.backup.pre`, `vardo.backup.exclude`, and dumps over `--stdin`.
6. **Drills.** `check --read-data-subset` rotation and scratch restores, on the existing badge.
7. **Restore elsewhere.** Into a new volume, then into a preview.

The example app can move to Vardo after step 5 and drop its own snapshotter.

## Open questions

- Should the system backup of Vardo's own database ever use restic? This proposal says no: disaster recovery stays on archives that open with `age` alone.
- Do apps on linked instances back up from their own host? Probably yes, with the repo password sent per run, but that waits on how linked instances run backups today.
