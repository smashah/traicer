import type { CallOutcome } from "./gateway";

export interface CallSummary {
  readonly failed: number;
  // Set only while the most recent call was not recorded.
  readonly lastProblem?: {
    readonly at: string;
    readonly kind: "failed" | "provider_rejected";
    readonly status?: number;
  };
  readonly providerRejected: number;
  readonly recorded: number;
}

const empty: CallSummary = { failed: 0, providerRejected: 0, recorded: 0 };

const add = (summary: CallSummary, outcome: CallOutcome, at: string): CallSummary => {
  const { lastProblem: _previous, ...counts } = summary;
  if (outcome.kind === "recorded") return { ...counts, recorded: counts.recorded + 1 };
  if (outcome.kind === "failed") {
    return { ...counts, failed: counts.failed + 1, lastProblem: { at, kind: "failed" } };
  }
  return {
    ...counts,
    lastProblem: { at, kind: "provider_rejected", status: outcome.status },
    providerRejected: counts.providerRejected + 1,
  };
};

export const createCallTally = (now: () => Date = () => new Date()) => {
  let total = empty;
  const byRun = new Map<string, CallSummary>();
  return {
    record: (outcome: CallOutcome, captureRunId?: string): void => {
      const at = now().toISOString();
      total = add(total, outcome, at);
      if (captureRunId) byRun.set(captureRunId, add(byRun.get(captureRunId) ?? empty, outcome, at));
    },
    takeRun: (captureRunId: string): CallSummary => {
      const summary = byRun.get(captureRunId) ?? empty;
      byRun.delete(captureRunId);
      return summary;
    },
    total: (): CallSummary => total,
  };
};
