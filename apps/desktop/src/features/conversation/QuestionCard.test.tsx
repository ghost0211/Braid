import type {
  PendingQuestion,
  QuestionItem,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useApprovalsStore } from "../../stores/approvals";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { applyQuestionEvent, useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ApprovalBadge, ApprovalInbox } from "../approvals";
import { Composer } from "../composer/Composer";
import { QuestionCard } from "./QuestionCard";
import {
  buildConversationRows,
  stripDuplicateQuestionFallbackText,
} from "./rows";

const SAMPLE_QUESTIONS: QuestionItem[] = [
  {
    id: "q1",
    header: "Target Env",
    prompt: "Which environment should we deploy to first?",
    options: [
      {
        id: "opt_1",
        label: "Staging",
        description: "Run full regression suite first",
        recommended: true,
      },
      {
        id: "opt_2",
        label: "Production",
        description: "Direct rollout",
        recommended: false,
      },
    ],
    multiSelect: false,
    allowOther: true,
    isSecret: false,
  },
  {
    id: "q2",
    header: "Checks",
    prompt: "Which checks should run before release?",
    options: [
      {
        id: "opt_1",
        label: "Rust tests",
        description: null,
        recommended: true,
      },
      {
        id: "opt_2",
        label: "Vitest suite",
        description: null,
        recommended: false,
      },
    ],
    multiSelect: true,
    allowOther: true,
    isSecret: false,
  },
];

beforeEach(() => {
  useQuestionsStore.getState().reset();
  useApprovalsStore.getState().reset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("QuestionCard interactive UI", () => {
  test("supports single-select radio, multi-select checkboxes, recommended badge, other input, and submission", async () => {
    const respondSpy = vi
      .spyOn(api, "questionRespond")
      .mockResolvedValue(undefined);

    render(
      <QuestionCard
        taskId="task-q-ui"
        provider="agy"
        requestId="req-1"
        title="Release Confirmation"
        mode="promptReply"
        questions={SAMPLE_QUESTIONS}
        resolution={null}
      />,
    );

    expect(screen.getByText("Release Confirmation")).toBeTruthy();
    expect(screen.getAllByText("推荐")).toHaveLength(2);
    expect(screen.getByText("Run full regression suite first")).toBeTruthy();

    const submitButton = screen.getByRole("button", {
      name: "提交回答",
    }) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);

    // Select single-choice radio in Q1
    const q1Group = screen.getByRole("radiogroup", {
      name: /Which environment should we deploy to first\?/,
    });
    const stagingRadio = within(q1Group).getByRole("radio", {
      name: /Staging/,
    }) as HTMLInputElement;
    fireEvent.click(stagingRadio);
    expect(stagingRadio.checked).toBe(true);
    // Still disabled because Q2 is unanswered
    expect(submitButton.disabled).toBe(true);

    // Select two checkboxes + custom "Other" text in Q2
    const q2Group = screen.getByRole("group", {
      name: /Which checks should run before release\?/,
    });
    const rustCheckbox = within(q2Group).getByRole("checkbox", {
      name: /Rust tests/,
    });
    const otherCheckbox = within(q2Group).getByRole("checkbox", {
      name: /其他/,
    });
    fireEvent.click(rustCheckbox);
    fireEvent.click(otherCheckbox);
    const otherInput = screen.getByLabelText("问题 2 的自定义回答");
    fireEvent.change(otherInput, { target: { value: "Smoke check" } });

    expect(submitButton.disabled).toBe(false);
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith(
        "task-q-ui",
        "req-1",
        [
          {
            questionId: "q1",
            selectedOptionIds: ["opt_1"],
            selectedLabels: ["Staging"],
          },
          {
            questionId: "q2",
            selectedOptionIds: ["opt_1"],
            selectedLabels: ["Rust tests"],
            customText: "Smoke check",
          },
        ],
        false,
      );
    });
  });

  test("renders password-masked input for secret questions, supports skip, and masks secret in resolved view", async () => {
    const respondSpy = vi
      .spyOn(api, "questionRespond")
      .mockResolvedValue(undefined);

    const secretQuestions: QuestionItem[] = [
      {
        id: "token",
        header: "Auth",
        prompt: "Enter temporary deploy token",
        options: [],
        multiSelect: false,
        allowOther: true,
        isSecret: true,
      },
    ];

    const { rerender } = render(
      <QuestionCard
        taskId="task-secret"
        provider="codex"
        requestId="req-secret"
        title={null}
        mode="blockingRpc"
        questions={secretQuestions}
        resolution={null}
      />,
    );

    const secretInput = screen.getByLabelText(
      "问题 1 的自定义回答",
    ) as HTMLInputElement;
    expect(secretInput.type).toBe("password");

    fireEvent.click(screen.getByRole("button", { name: "跳过 / 取消" }));
    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith(
        "task-secret",
        "req-secret",
        [],
        true,
      );
    });

    // Resolved answered summary masks secret values instead of exposing plaintext.
    rerender(
      <QuestionCard
        taskId="task-secret"
        provider="codex"
        requestId="req-secret"
        title="Auth Setup"
        mode="blockingRpc"
        questions={secretQuestions}
        resolution={{
          answers: [
            {
              questionId: "token",
              selectedOptionIds: [],
              selectedLabels: [],
              customText: "super-secret-value",
            },
          ],
          dismissed: false,
        }}
      />,
    );

    expect(screen.getByText(/已回答问卷/)).toBeTruthy();
    expect(screen.getByText("已输入（已隐藏）")).toBeTruthy();
    expect(screen.queryByText("super-secret-value")).toBeNull();

    // Dismissed compact view
    rerender(
      <QuestionCard
        taskId="task-secret"
        provider="codex"
        requestId="req-secret"
        title="Auth Setup"
        mode="blockingRpc"
        questions={secretQuestions}
        resolution={{ answers: [], dismissed: true }}
      />,
    );
    expect(screen.getByText(/已跳过问卷/)).toBeTruthy();
  });
});

describe("transcript reduction and agy plain-text fallback deduplication", () => {
  test("preserves PromptReply across turnCompleted, clears BlockingRpc, and resolves implicitly on next turnStarted", () => {
    const taskId = "task-fold";
    const envelopes: TaskEventEnvelope[] = [
      {
        taskId,
        seq: 1,
        ts: 1000,
        turnId: "turn-1",
        event: {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "Plan deployment" } }],
        },
      },
      {
        taskId,
        seq: 2,
        ts: 1005,
        turnId: "turn-1",
        event: {
          type: "toolCallStarted",
          itemId: "call_ask_1",
          kind: "other",
          title: "Run ask_question",
          input: {},
          locations: [],
        },
      },
      {
        taskId,
        seq: 3,
        ts: 1010,
        turnId: "turn-1",
        event: {
          type: "questionRequested",
          requestId: "call_ask_1",
          itemId: "call_ask_1",
          title: "Confirm rollout",
          mode: "promptReply",
          questions: SAMPLE_QUESTIONS,
        },
      },
      {
        taskId,
        seq: 4,
        ts: 1020,
        turnId: "turn-1",
        event: {
          type: "messageDelta",
          itemId: "msg-fallback-1",
          text: "Before proceeding, please confirm:\n\n1. Which environment should we deploy to first?\n- [1] (Recommended) Staging\n- [2] Production",
        },
      },
      {
        taskId,
        seq: 5,
        ts: 1025,
        turnId: "turn-1",
        event: { type: "messageDone", itemId: "msg-fallback-1" },
      },
      {
        taskId,
        seq: 6,
        ts: 1030,
        turnId: "turn-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: null,
          durationMs: 30,
        },
      },
    ];

    const afterTurn1 = applySequentialEvents(
      createTranscriptState(taskId),
      envelopes,
    );
    // PromptReply stays pending across turnCompleted!
    expect(afterTurn1.pendingQuestions).toHaveLength(1);
    expect(afterTurn1.pendingQuestions[0].requestId).toBe("call_ask_1");

    // Conversation rows keep intro prose, strip repeated `- [1]` list, hide redundant ask_question tool,
    // and never fold the pending question into an activityGroup!
    const rows = buildConversationRows(afterTurn1.items, "compact");
    expect(rows.some((r) => r.kind === "activityGroup")).toBe(false);
    const questionRow = rows.find((r) => r.items[0]?.kind === "question");
    expect(questionRow).toBeDefined();
    const agentRow = rows.find((r) => r.items[0]?.kind === "agent");
    expect(agentRow?.items[0]?.kind).toBe("agent");
    if (agentRow?.items[0]?.kind === "agent") {
      expect(agentRow.items[0].text).toBe("Before proceeding, please confirm:");
    }

    // Pure fallback text with no intro prose is suppressed completely.
    expect(
      stripDuplicateQuestionFallbackText(
        "1. Which environment should we deploy to first?\n- [1] (Recommended) Staging\n- [2] Production",
        SAMPLE_QUESTIONS,
      ),
    ).toBe("");
    // Unrelated agent text is left untouched.
    expect(
      stripDuplicateQuestionFallbackText(
        "All tests passed cleanly.",
        SAMPLE_QUESTIONS,
      ),
    ).toBeUndefined();

    // A subsequent manual plain-text turn implicitly resolves the pending PromptReply question.
    const afterTurn2 = applySequentialEvents(afterTurn1, [
      {
        taskId,
        seq: 7,
        ts: 2000,
        turnId: "turn-2",
        event: {
          type: "turnStarted",
          turnId: "turn-2",
          content: [{ text: { text: "[1] Staging" } }],
        },
      },
    ]);
    expect(afterTurn2.pendingQuestions).toHaveLength(0);
    const qItem = afterTurn2.items.find((i) => i.kind === "question");
    expect(qItem?.kind === "question" && qItem.resolution?.implicit).toBe(true);
  });

  test("clears BlockingRpc pending questions on turnCompleted", () => {
    const taskId = "task-rpc-clear";
    const state = applySequentialEvents(createTranscriptState(taskId), [
      {
        taskId,
        seq: 1,
        ts: 1000,
        turnId: "turn-1",
        event: {
          type: "questionRequested",
          requestId: "req-rpc",
          itemId: null,
          title: null,
          mode: "blockingRpc",
          questions: SAMPLE_QUESTIONS,
        },
      },
      {
        taskId,
        seq: 2,
        ts: 1100,
        turnId: "turn-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "cancelled",
          usage: null,
          durationMs: 100,
        },
      },
    ]);
    expect(state.pendingQuestions).toHaveLength(0);
  });
});

describe("Composer image guard & ApprovalBadge blocking questionnaire integration", () => {
  test("Composer shows pending questionnaire banner, blocks sending with image attachments, and unblocks after removal", async () => {
    const seed = createSeedState();
    const qTask = seed.tasks.find((t) => t.id === "task-questionnaire-agy");
    expect(qTask).toBeDefined();
    if (!qTask) return;

    useProvidersStore.setState({ providers: seed.providers });
    useTasksStore.setState({ tasks: seed.tasks, ready: true });
    useUiStore.getState().selectTask(qTask.id);
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [qTask.id]: applySequentialEvents(
          createTranscriptState(qTask.id),
          seed.eventsByTask[qTask.id] ?? [],
        ),
      },
    }));

    // Attach an image + text to the task draft while PromptReply question is pending.
    useDraftsStore.getState().update(qTask.id, () => ({
      text: "Here is a screenshot",
      images: [
        {
          id: "img-1",
          name: "error.png",
          mimeType: "image/png",
          dataBase64: "iVBORw0KGgo=",
        },
      ],
      files: [],
    }));

    const promptSpy = vi.spyOn(api, "taskPrompt");

    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );

    // Warning alert banner must appear and Send button must be disabled!
    expect(screen.getByText(/待回答问卷期间暂不支持附带图片发送/)).toBeTruthy();
    const sendButton = screen.getByRole("button", {
      name: "发送消息",
    }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    // Click one-click "移除图片" button to clear images -> banner switches to info hint and Send enables.
    fireEvent.click(screen.getByRole("button", { name: "移除图片" }));
    await waitFor(() => {
      expect(
        screen.getByText(/当前有待回答问卷，可直接点击上方问卷提交/),
      ).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    expect(promptSpy).not.toHaveBeenCalled();
  });

  test("Mock API rejects image attachments on pending PromptReply task without corrupting status", async () => {
    const mock = createMockApi({ speed: 100 });
    await expect(
      mock.taskPrompt("task-questionnaire-agy", [
        { text: { text: "reply with screenshot" } },
        { image: { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" } },
      ]),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const taskAfter = await mock.taskGet("task-questionnaire-agy");
    expect(taskAfter.status).toBe("idle");
    const pending = await mock.questionListPending();
    expect(pending.some((q) => q.requestId === "call_ask_seed_1")).toBeTruthy();
  });

  test("ApprovalBadge and ApprovalInbox surface BlockingRpc pending questionnaires", async () => {
    const seed = createSeedState();
    useTasksStore.setState({ tasks: seed.tasks, ready: true });
    useApprovalsStore.setState({ pending: [], ready: true });
    useQuestionsStore.setState({
      pending: [
        {
          taskId: "task-running",
          taskTitle: "Codex Blocking Question",
          provider: "codex",
          requestId: "req-block-inbox",
          itemId: null,
          title: "Choose migration strategy",
          mode: "blockingRpc",
          questions: SAMPLE_QUESTIONS,
          requestedAt: Date.now(),
        },
      ],
      ready: true,
    });

    vi.spyOn(api, "approvalListPending").mockResolvedValue([]);
    vi.spyOn(api, "questionListPending").mockResolvedValue(
      useQuestionsStore.getState().pending,
    );

    render(
      <TooltipProvider>
        <ApprovalBadge />
        <ApprovalInbox autoFocus={false} />
      </TooltipProvider>,
    );

    const badge = screen.getByRole("button", { name: /1 条待审批/ });
    expect(badge.getAttribute("data-count")).toBe("1");
    expect(screen.getByText(/Choose migration strategy/)).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "前往回答" }));
    });
    expect(useUiStore.getState().selectedTaskId).toBe("task-running");
  });

  test("BlockingRpc supersedes PromptReply with the same itemId in transcript and global question store", () => {
    const taskId = "task-agy-elicit-dedup";
    const envelopes: TaskEventEnvelope[] = [
      {
        taskId,
        seq: 1,
        ts: 1000,
        turnId: "turn-1",
        event: {
          type: "questionRequested",
          requestId: "call_ask_1",
          itemId: "call_ask_1",
          title: null,
          mode: "promptReply",
          questions: SAMPLE_QUESTIONS,
        },
      },
      {
        taskId,
        seq: 2,
        ts: 1003,
        turnId: "turn-1",
        event: {
          type: "questionRequested",
          requestId: "elicit-1",
          itemId: "call_ask_1",
          title: "The agent has 2 questions.",
          mode: "blockingRpc",
          questions: SAMPLE_QUESTIONS,
        },
      },
      {
        taskId,
        seq: 3,
        ts: 2000,
        turnId: "turn-1",
        event: {
          type: "questionResolved",
          requestId: "elicit-1",
          answers: [
            {
              questionId: "q1",
              selectedOptionIds: ["opt_1"],
              selectedLabels: ["Staging"],
            },
          ],
          dismissed: false,
        },
      },
    ];

    const stateAfterBlocking = applySequentialEvents(
      createTranscriptState(taskId),
      envelopes.slice(0, 2),
    );
    const questionsBeforeResolve = stateAfterBlocking.items.filter(
      (item) => item.kind === "question",
    );
    expect(questionsBeforeResolve).toHaveLength(1);
    expect(questionsBeforeResolve[0]).toMatchObject({
      requestId: "elicit-1",
      mode: "blockingRpc",
      itemId: "call_ask_1",
    });
    expect(stateAfterBlocking.pendingQuestions).toHaveLength(1);
    expect(stateAfterBlocking.pendingQuestions[0]?.requestId).toBe("elicit-1");

    const stateAfterResolve = applySequentialEvents(
      stateAfterBlocking,
      envelopes.slice(2),
    );
    expect(stateAfterResolve.pendingQuestions).toHaveLength(0);
    const questionsAfterResolve = stateAfterResolve.items.filter(
      (item) => item.kind === "question",
    );
    expect(questionsAfterResolve).toHaveLength(1);
    expect(questionsAfterResolve[0]?.resolution?.dismissed).toBe(false);

    // Verify global question store reducer supersedes PromptReply as well.
    let globalPending: PendingQuestion[] = [];
    const r1 = applyQuestionEvent(globalPending, envelopes[0], {
      title: "Agy Task",
      provider: "agy",
    });
    globalPending = r1.pending;
    expect(globalPending).toHaveLength(1);

    const r2 = applyQuestionEvent(globalPending, envelopes[1], {
      title: "Agy Task",
      provider: "agy",
    });
    globalPending = r2.pending;
    expect(globalPending).toHaveLength(1);
    expect(globalPending[0]?.requestId).toBe("elicit-1");
    expect(r2.resolvedKeys).toEqual([`${taskId}:call_ask_1`]);

    const r3 = applyQuestionEvent(globalPending, envelopes[2], {
      title: "Agy Task",
      provider: "agy",
    });
    expect(r3.pending).toHaveLength(0);
  });
});
