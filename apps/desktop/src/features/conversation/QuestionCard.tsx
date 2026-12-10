import type {
  QuestionAnswer,
  QuestionItem,
  QuestionReplyMode,
} from "@braid/protocol-ts";
import {
  Check,
  CheckCircle2,
  HelpCircle,
  LoaderCircle,
  XCircle,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, ProviderDot } from "../../components/ui";
import { useT } from "../../i18n";
import { questionKey, useQuestionsStore } from "../../stores/questions";
import type { QuestionResolution } from "../../stores/transcript";

export interface QuestionCardProps {
  taskId: string;
  provider: string;
  requestId: string;
  title: string | null;
  mode: QuestionReplyMode;
  questions: QuestionItem[];
  resolution: QuestionResolution | null;
}

interface DraftQuestionSelection {
  selectedOptionIds: string[];
  otherSelected: boolean;
  customText: string;
}

function emptySelection(question: QuestionItem): DraftQuestionSelection {
  return {
    selectedOptionIds: [],
    otherSelected: question.options.length === 0,
    customText: "",
  };
}

function isQuestionAnswered(
  question: QuestionItem,
  draft: DraftQuestionSelection | undefined,
): boolean {
  if (!draft) return false;
  if (draft.selectedOptionIds.length > 0) return true;
  if (
    (draft.otherSelected || question.options.length === 0) &&
    draft.customText.trim().length > 0
  ) {
    return true;
  }
  return false;
}

function buildQuestionAnswers(
  questions: readonly QuestionItem[],
  drafts: Record<string, DraftQuestionSelection>,
): QuestionAnswer[] {
  return questions.map((q) => {
    const draft = drafts[q.id] ?? emptySelection(q);
    const selectedOptionIds = draft.selectedOptionIds.filter((id) =>
      q.options.some((opt) => opt.id === id),
    );
    const selectedLabels = selectedOptionIds
      .map((id) => q.options.find((opt) => opt.id === id)?.label)
      .filter((label): label is string => Boolean(label));
    const trimmedCustom =
      draft.otherSelected || q.options.length === 0
        ? draft.customText.trim()
        : "";
    return {
      questionId: q.id,
      selectedOptionIds,
      selectedLabels,
      ...(trimmedCustom ? { customText: trimmedCustom } : {}),
    };
  });
}

function formatResolvedAnswer(
  question: QuestionItem,
  answer: QuestionAnswer | undefined,
  secretLabel: string,
): string {
  if (!answer) return "";
  const parts: string[] = [];
  if (answer.selectedLabels.length > 0) {
    parts.push(...answer.selectedLabels);
  } else if (answer.selectedOptionIds.length > 0) {
    for (const id of answer.selectedOptionIds) {
      const label = question.options.find((opt) => opt.id === id)?.label ?? id;
      parts.push(label);
    }
  }
  const custom = answer.customText?.trim();
  if (custom) {
    parts.push(question.isSecret ? secretLabel : custom);
  }
  return parts.join(" · ");
}

function QuestionOptionButton({
  multiSelect,
  name,
  checked,
  disabled,
  className,
  index,
  label,
  description,
  recommended,
  recommendedText,
  onSelect,
}: {
  multiSelect: boolean;
  name: string;
  checked: boolean;
  disabled: boolean;
  className?: string;
  index: number;
  label: string;
  description?: string | null;
  recommended?: boolean;
  recommendedText: string;
  onSelect: () => void;
}) {
  return (
    <label
      className={className ? `question-option ${className}` : "question-option"}
      data-selected={checked ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
    >
      <input
        type={multiSelect ? "checkbox" : "radio"}
        name={multiSelect ? undefined : name}
        checked={checked}
        disabled={disabled}
        className="question-option-native"
        onChange={onSelect}
      />
      <span
        className="question-option-control"
        data-multi={multiSelect ? "true" : undefined}
        aria-hidden="true"
      >
        {checked && <Check size={11} strokeWidth={2.75} />}
      </span>
      <span className="question-option-index" aria-hidden="true">
        {index}
      </span>
      <span className="question-option-content">
        <span className="question-option-label-row">
          <span className="question-option-label">{label}</span>
          {recommended && (
            <span className="question-recommended-badge">
              {recommendedText}
            </span>
          )}
        </span>
        {description && (
          <span className="question-option-desc">{description}</span>
        )}
      </span>
    </label>
  );
}

/** Interactive questionnaire card supporting single-select, multi-select, custom "Other", and secret inputs. */
export function QuestionCard({
  taskId,
  provider,
  requestId,
  title,
  mode,
  questions,
  resolution,
}: QuestionCardProps) {
  const t = useT();
  const baseId = useId();
  const key = questionKey(taskId, requestId);
  const submitting = useQuestionsStore((state) =>
    Boolean(state.submitting[key]),
  );
  const respond = useQuestionsStore((state) => state.respond);

  const [drafts, setDrafts] = useState<Record<string, DraftQuestionSelection>>(
    () => {
      const initial: Record<string, DraftQuestionSelection> = {};
      for (const q of questions) {
        initial[q.id] = emptySelection(q);
      }
      return initial;
    },
  );
  const otherInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    setDrafts((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const q of questions) {
        if (!next[q.id]) {
          next[q.id] = emptySelection(q);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [questions]);

  const cardTitle = title?.trim() || t("question.card.defaultTitle");
  const countLabel =
    questions.length === 1
      ? t("question.card.singleQuestionCount")
      : t("question.card.countBadge", { count: questions.length });

  const allAnswered = useMemo(
    () =>
      questions.length > 0 &&
      questions.every((q) => isQuestionAnswered(q, drafts[q.id])),
    [questions, drafts],
  );

  if (resolution) {
    if (resolution.dismissed) {
      return (
        <div
          className="question-resolved question-resolved--dismissed"
          data-outcome="dismissed"
        >
          <XCircle size={14} aria-hidden="true" />
          <span className="question-resolved-title">
            {t("question.card.dismissedTitle")}
            {title?.trim() ? ` · ${title.trim()}` : ""}
          </span>
        </div>
      );
    }

    const answerById = new Map(
      resolution.answers.map((ans) => [ans.questionId, ans]),
    );
    return (
      <section
        className="question-resolved question-resolved--answered"
        data-outcome="answered"
        aria-label={t("question.card.answeredSummaryAria")}
      >
        <div className="question-resolved-header">
          <CheckCircle2
            size={14}
            className="question-resolved-icon"
            aria-hidden="true"
          />
          <ProviderDot provider={provider} />
          <span className="question-resolved-title">
            {t("question.card.resolvedTitle")}
            {title?.trim() ? ` · ${title.trim()}` : ""}
          </span>
        </div>
        <dl className="question-resolved-list">
          {questions.map((q) => {
            const answerText = formatResolvedAnswer(
              q,
              answerById.get(q.id),
              t("question.card.secretMasked"),
            );
            if (!answerText) return null;
            return (
              <div key={q.id} className="question-resolved-row">
                <dt className="question-resolved-prompt">
                  {q.header ? `${q.header} · ` : ""}
                  {q.prompt}
                </dt>
                <dd className="question-resolved-answer">{answerText}</dd>
              </div>
            );
          })}
        </dl>
      </section>
    );
  }

  const toggleOption = (question: QuestionItem, optionId: string) => {
    if (submitting) return;
    setDrafts((previous) => {
      const current = previous[question.id] ?? emptySelection(question);
      if (question.multiSelect) {
        const exists = current.selectedOptionIds.includes(optionId);
        const nextIds = exists
          ? current.selectedOptionIds.filter((id) => id !== optionId)
          : [...current.selectedOptionIds, optionId];
        return {
          ...previous,
          [question.id]: {
            ...current,
            selectedOptionIds: nextIds,
          },
        };
      }
      return {
        ...previous,
        [question.id]: {
          ...current,
          selectedOptionIds: [optionId],
          otherSelected: false,
        },
      };
    });
  };

  const toggleOther = (question: QuestionItem) => {
    if (submitting) return;
    setDrafts((previous) => {
      const current = previous[question.id] ?? emptySelection(question);
      if (question.multiSelect) {
        const nextOther = !current.otherSelected;
        if (nextOther) {
          queueMicrotask(() => otherInputRefs.current[question.id]?.focus());
        }
        return {
          ...previous,
          [question.id]: {
            ...current,
            otherSelected: nextOther,
          },
        };
      }
      queueMicrotask(() => otherInputRefs.current[question.id]?.focus());
      return {
        ...previous,
        [question.id]: {
          ...current,
          selectedOptionIds: [],
          otherSelected: true,
        },
      };
    });
  };

  const updateCustomText = (question: QuestionItem, value: string) => {
    setDrafts((previous) => {
      const current = previous[question.id] ?? emptySelection(question);
      return {
        ...previous,
        [question.id]: {
          ...current,
          selectedOptionIds: question.multiSelect
            ? current.selectedOptionIds
            : value.trim().length > 0
              ? []
              : current.selectedOptionIds,
          otherSelected: true,
          customText: value,
        },
      };
    });
  };

  const handleSubmit = () => {
    if (!allAnswered || submitting) return;
    const answers = buildQuestionAnswers(questions, drafts);
    void respond(taskId, requestId, answers, false).catch(() => undefined);
  };

  const handleSkip = () => {
    if (submitting) return;
    void respond(taskId, requestId, [], true).catch(() => undefined);
  };

  return (
    <article
      className="question-card"
      data-task-id={taskId}
      data-request-id={requestId}
      data-mode={mode}
      aria-label={t("question.card.aria", { title: cardTitle })}
    >
      <header className="question-card-header">
        <HelpCircle
          size={14}
          className="question-card-icon"
          aria-hidden="true"
        />
        <ProviderDot provider={provider} />
        <strong className="question-card-title">{cardTitle}</strong>
        <span className="question-card-count">{countLabel}</span>
      </header>

      <div className="question-card-body">
        {questions.map((question, qIndex) => {
          const draft = drafts[question.id] ?? emptySelection(question);
          const groupLabelId = `${baseId}-q-${qIndex}`;
          const hasOptions = question.options.length > 0;
          const showOtherToggle = hasOptions && question.allowOther;
          const showOtherInput =
            !hasOptions || (question.allowOther && draft.otherSelected);

          return (
            <section
              key={question.id}
              className="question-item"
              aria-labelledby={groupLabelId}
            >
              <div className="question-item-head">
                {question.header && (
                  <span className="question-item-header-tag">
                    {question.header}
                  </span>
                )}
                {question.multiSelect && (
                  <span className="question-item-multi-tag">
                    {t("question.card.multiHint")}
                  </span>
                )}
              </div>
              <div id={groupLabelId} className="question-item-prompt">
                {questions.length > 1 ? `${qIndex + 1}. ` : ""}
                {question.prompt}
              </div>

              {hasOptions &&
                (() => {
                  const groupName = `${baseId}-radio-${qIndex}`;
                  const optionNodes = (
                    <>
                      {question.options.map((option, optIndex) => (
                        <QuestionOptionButton
                          key={option.id}
                          multiSelect={question.multiSelect}
                          name={groupName}
                          checked={draft.selectedOptionIds.includes(option.id)}
                          disabled={submitting}
                          index={optIndex + 1}
                          label={option.label}
                          description={option.description}
                          recommended={option.recommended}
                          recommendedText={t("question.card.recommended")}
                          onSelect={() => toggleOption(question, option.id)}
                        />
                      ))}

                      {showOtherToggle && (
                        <QuestionOptionButton
                          multiSelect={question.multiSelect}
                          name={groupName}
                          checked={draft.otherSelected}
                          disabled={submitting}
                          className="question-option--other"
                          index={question.options.length + 1}
                          label={t("question.card.otherOption")}
                          recommendedText={t("question.card.recommended")}
                          onSelect={() => toggleOther(question)}
                        />
                      )}
                    </>
                  );

                  return question.multiSelect ? (
                    <fieldset
                      className="question-options"
                      aria-labelledby={groupLabelId}
                    >
                      {optionNodes}
                    </fieldset>
                  ) : (
                    <div
                      className="question-options"
                      role="radiogroup"
                      aria-labelledby={groupLabelId}
                    >
                      {optionNodes}
                    </div>
                  );
                })()}

              {showOtherInput && (
                <div className="question-other-input-wrap">
                  <input
                    ref={(node) => {
                      otherInputRefs.current[question.id] = node;
                    }}
                    type={question.isSecret ? "password" : "text"}
                    className="question-other-input"
                    value={draft.customText}
                    disabled={submitting}
                    autoComplete={question.isSecret ? "off" : undefined}
                    aria-label={t("question.card.otherInputAria", {
                      index: qIndex + 1,
                    })}
                    placeholder={
                      question.isSecret
                        ? t("question.card.secretPlaceholder")
                        : t("question.card.otherPlaceholder")
                    }
                    onChange={(event) =>
                      updateCustomText(question, event.target.value)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && allAnswered && !submitting) {
                        event.preventDefault();
                        handleSubmit();
                      }
                    }}
                  />
                </div>
              )}
            </section>
          );
        })}
      </div>

      <footer className="question-card-footer">
        <Button
          type="button"
          variant="primary"
          disabled={!allAnswered || submitting}
          onClick={handleSubmit}
        >
          {submitting && (
            <LoaderCircle size={13} className="spin" aria-hidden="true" />
          )}
          <span>
            {submitting
              ? t("question.card.submitting")
              : t("question.card.submit")}
          </span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={submitting}
          onClick={handleSkip}
        >
          {t("question.card.skip")}
        </Button>
      </footer>
    </article>
  );
}
