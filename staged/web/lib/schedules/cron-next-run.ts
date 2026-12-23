import { execFileSync } from "child_process";
import { normalizeCronExpression } from "./cron-validation";

const CRONITER_SCRIPT = `
from datetime import datetime
from croniter import croniter
from zoneinfo import ZoneInfo
import sys

cron_expr = sys.argv[1]
after_ms = sys.argv[2] if len(sys.argv) > 2 else ""
timezone = ZoneInfo(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else None
if after_ms:
    base = datetime.fromtimestamp(int(after_ms) / 1000, timezone)
elif timezone:
    base = datetime.now(timezone)
else:
    base = datetime.now()

if timezone:
    base = base.replace(tzinfo=None)

iterator = croniter(cron_expr, base)
next_run = iterator.get_next(datetime)
if timezone:
    next_run = next_run.replace(tzinfo=timezone)
print(next_run.isoformat())
`;

interface CalculateCronNextRunOptions {
  afterMs?: number;
  timezone?: string;
  timeoutMs?: number;
}

export function calculateCronNextRun(
  cron: string,
  { afterMs, timezone, timeoutMs = 2000 }: CalculateCronNextRunOptions = {},
): string | null {
  const safeCron = normalizeCronExpression(cron);
  const args = ["-c", CRONITER_SCRIPT, safeCron];
  if (afterMs !== undefined || timezone !== undefined) {
    args.push(afterMs === undefined ? "" : String(Math.floor(afterMs)));
  }
  if (timezone !== undefined) args.push(timezone);
  if (afterMs !== undefined) {
    if (!Number.isFinite(afterMs) || afterMs < 0) return null;
  }

  try {
    const result = execFileSync("python3", args, {
      encoding: "utf-8",
      timeout: timeoutMs,
      shell: false,
    });
    return result.trim() || null;
  } catch {
    return null;
  }
}
