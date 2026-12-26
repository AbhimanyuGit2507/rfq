# ADR-043: A backup login under row security, and who watches the worker

Date: 2026-12-26. Status: accepted.

## Backup

`pg_dump` stops at a table with forced row security unless the login is a superuser or has BYPASSRLS. Several hosting providers give
out neither. The backup now signs in as `cd_backup`. Row security applies to it, and a policy `backup_reads` on every table shows it
all rows. It can read and do nothing else, so its password on the backup machine is worth less than an admin's.

The danger is silence: a table without that policy would be saved empty. `scripts/backup-db.sh` therefore asks the database first and
saves nothing when a table lacks the policy or the login is another one. A test backs up and restores with logins that are not
superusers.

## The login of the app

In production the app does not start with a login that is a superuser, has BYPASSRLS or belongs to the owner of the platform tables.
With such a login everything works, and the walls between customers are gone without any sign of it.

## The worker

A stopped worker cannot report itself, and the API's own health check must stay green, or the server would restart an API that works.
The worker writes the time to Redis every 30 seconds. The API reads it every minute, and after four minutes without news it writes to
the operators, once a day at most. `/v1/health/worker` says the same to an uptime check from outside, which is still needed for the
case that both are gone.

## Stopping

NestJS ends in three steps. Jobs are finished in the first, open requests in the second, and the database and Redis close in the last.
Before, the database closed first and running jobs failed and were tried again.

## What is deleted by itself

Once a day: sign-ins 30 days after they ended, the AI's answers after 90 days, records of AI calls after 13 months, mail to unknown
addresses after 30 days. Original emails of customers are not deleted by age: they are the customer's records, they are part of the
export, and nobody asked for them to go. They go with the workspace.
