import type { PendingQuestion } from "@braid/protocol-ts";
import { useApprovalsStore } from "../../stores/approvals";
import { useQuestionsStore } from "../../stores/questions";

/** Counts blocking interactive questionnaires that require user response in the inbox. */
export function countBlockingQuestions(
  items: readonly Pick<PendingQuestion, "mode">[],
): number {
  let count = 0;
  for (const item of items) {
    if (item.mode === "blockingRpc") count += 1;
  }
  return count;
}

/** Reactive total badge count combining pending approvals and pending blocking questionnaires. */
export function usePendingInboxCount(): number {
  const approvalCount = useApprovalsStore((state) => state.pending.length);
  const blockingQuestionCount = useQuestionsStore((state) =>
    countBlockingQuestions(state.pending),
  );
  return approvalCount + blockingQuestionCount;
}
