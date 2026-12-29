# Schedules

Cron-based chain execution with retries and error handling.

## Overview

Schedules enable automated, recurring chain execution based on cron expressions.

## Configuration

**Storage:** all schedules live in one org-level file, `{orgRoot}/schedules.json`
— not one file per schedule. Snooze state is separate, at
`{orgRoot}/schedules/{id}/.snooze`.

Canonical schema: `lib/schemas/schedule.schema.json`. It sets
`additionalProperties: false`, so unknown fields are rejected. Required:
`id`, `chainId`, `workspaceId`, `cron`, `timezone`.

When a schedule includes a `trigger` object, its `type` must be `cron`, `file`,
or `interval`; unknown or missing types are rejected. Omit `trigger` to use the
legacy top-level `cron` and `timezone` fields.

```json
{
  "id": "daily-report",
  "chainId": "daily-summary",
  "workspaceId": "local",
  "cron": "0 9 * * *",
  "timezone": "America/New_York",
  "enabled": true,
  "goal": "Optional prompt text injected as the chain goal at runtime",
  "createdAt": "2026-07-15T09:00:00Z",
  "updatedAt": "2026-07-15T09:00:00Z"
}
```

A schedule binds a **chain** to a workspace. There is no `taskId` or embedded
task; `docs/schedule-schema-v2-spec.md` proposes that, but it is unbuilt.

## File Triggers

File-trigger schedules select a directory, glob, and one or both event types:

```json
{
  "type": "file",
  "directory": "/drop/incoming",
  "glob": "*.csv",
  "events": ["created", "modified"]
}
```

`created` fires when a matching file first appears, and `modified` fires when a
previously observed file's modification time or size changes. Only event types
listed in `events` are emitted.

Retry and backoff are not schedule fields. Retry policy is per-agent in
`chain.json` and is owned by `web/lib/runner-v2/retry-circuit.ts`.

## Cron Syntax

Standard 5-field cron expression:

Schedule validation checks the expression with the same cron parser used to
calculate its next run, so out-of-range field values are rejected.

```
* * * * *
│ │ │ │ │
│ │ │ │ └─ Day of week (0-6, 0 = Sunday)
│ │ │ └─── Month (1-12)
│ │ └───── Day of month (1-31)
│ └─────── Hour (0-23)
└───────── Minute (0-59)
```

**Examples:**
- `0 9 * * *` - Daily at 9 AM
- `*/30 * * * *` - Every 30 minutes
- `0 0 * * 0` - Weekly on Sunday midnight
- `0 9 * * 1-5` - Weekdays at 9 AM

Schedule conflict detection compares the actual minute values from wildcard,
step (such as `*/15`), and numeric minute fields. Schedules that share a run
time are reported as conflicts.

## Timezones

All schedules use the configured timezone:

```json
{
  "timezone": "UTC"
}
```

**Common timezones:**
- `UTC` - Universal Coordinated Time
- `America/New_York` - Eastern Time
- `America/Los_Angeles` - Pacific Time
- `Europe/London` - London Time

Embedded chain schedules use `config.schedule.timezone` when checking whether a
run is due and when showing the next run. If that is omitted, they use
`config.timezone`, then default to UTC.

## Retry Policy

**Exponential backoff (default):**
```json
{
  "max_retries": 3,
  "backoff": "exponential",
  "initial_delay": 60,
  "max_delay": 3600
}
```

**Fixed delay:**
```json
{
  "max_retries": 5,
  "backoff": "fixed",
  "delay": 120
}
```

**No retries:**
```json
{
  "max_retries": 0
}
```

## Timeout

**Per-chain timeout:**
```json
{
  "timeout": 300
}
```

If a chain exceeds the timeout, it's marked as failed and retry policy applies.

## Error Handling

**Failure modes:**
- Agent crashes → retry next scheduled execution
- Chain timeout → mark as failed, apply retry policy
- Schedule miss → skip (no backfill)

**Notifications:**
- Configure webhook for failure alerts
- Set up email notifications for critical schedules

## Management

**List schedules:**
```bash
mentiko schedules list
```

**Create schedule:**
```bash
mentiko schedules create daily-report.json
```

**Enable/disable:**
```bash
mentiko schedules disable daily-report
mentiko schedules enable daily-report
```

**Delete:**
```bash
mentiko schedules delete daily-report
```

## Best Practices

- Use UTC for timezone-independent schedules
- Set appropriate timeouts to prevent stuck chains
- Configure retry policy for external API calls
- Monitor execution logs for patterns
- Test cron expressions at [crontab.guru](https://crontab.guru)

**TODO:** Schedule history, execution metrics, backfill support
