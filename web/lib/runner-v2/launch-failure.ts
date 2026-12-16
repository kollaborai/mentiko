const SAFE_LAUNCH_ERROR_CLASSES = new Set([
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

type LaunchFailureSource = "chain" | "routed";

/** Return a bounded, non-sensitive category for launch failures. */
export function launchFailureCategory(error: unknown, source: LaunchFailureSource): string {
  let errorClass = "Error";
  if (error instanceof Error) {
    try {
      const name = Object.getPrototypeOf(error)?.constructor?.name;
      if (typeof name === "string" && SAFE_LAUNCH_ERROR_CLASSES.has(name)) errorClass = name;
    } catch {
      // A hostile error object must not prevent recording a safe failure category.
    }
  }
  return `${source}_launch_failed:${errorClass}`;
}
