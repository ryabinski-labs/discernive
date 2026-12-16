# Restore drill

> §10.6/NFR-12's second half, and #190's third acceptance criterion: "a
> restore from backup is performed and timed at least once, and the result is
> written down." Alerting (`internal/monitor`, `docs/adr/0035-the-watcher-is-a-third-process.md`)
> is the first half — noticing something is wrong. This is the other one:
> proving the backup nobody has ever needed actually restores.

A backup that is configured but never restored is a belief, not a control.
PITR has been enabled on `discernive-production-table` since the table was
created (`infra/terraform/modules/data/dynamodb.tf`) and nobody has ever
exercised it. This document is the procedure; the **Drill log** at the bottom
is the record §10.6 requires.

## What this drills, and what it does not

DynamoDB point-in-time recovery restores to a **new table**, always — there is
no operation that restores over the original. That makes this drill low-risk
by construction: the worst case is an extra table that costs a few cents until
it is deleted, not a production incident. It is also why this can be run
against the real production table rather than a synthetic stand-in: a drill
against fixture data proves the API call works, not that the *data* the
platform actually holds comes back intact.

What it does not drill: application-level recovery (pointing a running API at
the restored table, or replaying events past the restore point), which is a
separate, larger exercise and out of scope for the acceptance criterion this
closes.

## Procedure

Read-only against the live table until step 4; nothing here mutates
`discernive-production-table`.

1. **Confirm PITR is actually enabled**, not just declared in Terraform:

   ```sh
   aws dynamodb describe-continuous-backups \
     --table-name discernive-production-table --region us-east-1
   ```

   Check `PointInTimeRecoveryStatus` is `ENABLED` and note
   `EarliestRestorableDateTime`/`LatestRestorableDateTime` — the restore
   target in step 2 must fall inside that window.

2. **Record a checkpoint** to verify against after restore: total item count
   and one specific item's content, both easy to eyeball.

   ```sh
   aws dynamodb describe-table --table-name discernive-production-table \
     --region us-east-1 --query 'Table.ItemCount'
   ```

3. **Start the timer, then restore to a new table.** Name it so it cannot be
   mistaken for a real table and does not collide with anything else in this
   AWS account — `discernive-restore-drill-<date>` — and tag it so it is
   identifiable in the console without reading the name closely.

   ```sh
   date -u +%H:%M:%S   # t0
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name discernive-production-table \
     --target-table-name discernive-restore-drill-<date> \
     --use-latest-restorable-time \
     --region us-east-1
   ```

4. **Wait for the restored table to become `ACTIVE`**, and stop the timer
   there — that is the number this drill is measuring, not how long the CLI
   call took to return (`restore-table-to-point-in-time` returns once the
   restore *starts*, not once it finishes).

   ```sh
   aws dynamodb wait table-exists --table-name discernive-restore-drill-<date> --region us-east-1
   date -u +%H:%M:%S   # t1
   aws dynamodb describe-table --table-name discernive-restore-drill-<date> \
     --region us-east-1 --query 'Table.TableStatus'
   ```

5. **Verify the data, not just the table.** Compare the item count from step 2
   and spot-check the same item by key on the restored table. Use a real
   `Scan --select COUNT`, not `describe-table`'s `ItemCount` — that figure is a
   periodic CloudWatch-derived estimate and reads `0` for a while immediately
   after a restore, which looks exactly like an empty table if you don't know
   that. It costs a full table scan (cheap at this table's size; reconsider for
   a much larger one) but it is the number that is actually true right now.

   ```sh
   aws dynamodb scan --table-name discernive-restore-drill-<date> \
     --region us-east-1 --select COUNT
   aws dynamodb get-item --table-name discernive-restore-drill-<date> \
     --region us-east-1 --key '{"PK":{"S":"<same PK as step 2's item>"},"SK":{"S":"<same SK>"}}'
   ```

6. **Tear down.** The restored table is not needed after verification, and
   PAY_PER_REQUEST billing means it keeps costing storage for every item it
   holds until deleted.

   ```sh
   aws dynamodb delete-table --table-name discernive-restore-drill-<date> --region us-east-1
   ```

7. **Write the result below.** Timing, item counts, and anything that did not
   go as expected — a drill that goes perfectly and is never written down
   teaches the next reader nothing.

## Drill log

| Date | Operator | Restore start → ACTIVE | Item count (source / restored) | Spot-check | Notes |
|---|---|---|---|---|---|
| 2026-08-19 | Claude (agent), on request | 10:26:39 → 10:31:13 UTC (**4m34s**) | 2547 / 2547 | `PROJECT#proj_b602aa6ca41d2874b5112672fc08d0ac` / `CAP#api:account:export-data` — byte-identical, all 15 attributes | `discernive-restore-drill-2026-08-19` in us-east-1, `--use-latest-restorable-time`. `describe-table`'s `ItemCount` read `0` immediately after `ACTIVE` — the stale-estimate trap step 5 now warns about; a `Scan --select COUNT` gave the real 2547 and is what's recorded here. Restore table deleted immediately after verification; production table confirmed unchanged (`ACTIVE`, 2547 items) both before the drill and after teardown. No application-level recovery was exercised — see "What this drills, and what it does not" above. |

## Escalation path this drill validates

The procedure above is also the first half of `docs/runbooks/api-unready.md`'s
worst case — total data loss, not just an unreachable replica. If that ever
happens for real: skip step 6 (do not delete the restored table), point a
freshly-deployed API at it via `TABLE_NAME`, and treat everything after "wait
for `ACTIVE`" as the actual incident response rather than a drill.
