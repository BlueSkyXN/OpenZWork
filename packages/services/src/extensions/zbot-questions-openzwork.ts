import {
  ExtensionError,
  type CapabilityInput,
  type CapabilityOutput,
  type SessionResolveInteractionInput,
  type SessionResolveInteractionResult,
} from "@zcode/shared/extension-host";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import type { CapabilityCallContext } from "./capabilityTypes.js";
import type { SessionInteractionsRead, SessionReads } from "./sessionReads.js";
import type { SessionsBackend } from "./sessionsBackend.js";

export interface ZbotQuestions {
  readUserQuestions(
    call: CapabilityCallContext,
    sessionId: string,
  ): Promise<CapabilityOutput<"sessions.readUserQuestions">>;
  answerUserQuestion(
    call: CapabilityCallContext,
    input: CapabilityInput<"sessions.answerUserQuestion">,
  ): Promise<SessionResolveInteractionResult>;
}

export function createZbotQuestions(
  sessions: SessionsBackend,
  reads: SessionReads,
  submit: (
    call: CapabilityCallContext,
    capability: string,
    target: SessionInteractionsRead["target"],
    input: SessionResolveInteractionInput,
  ) => Promise<CommandAck["status"]>,
): ZbotQuestions {
  // OpenZWork(OZ-F015)：ExitPlanMode 和 MCP 表单也使用 userInput；只公开真正的 AskUserQuestion。
  function ordinaryQuestions(event: SessionInteractionsRead["event"]) {
    return event.interactions.flatMap(({ interactionId, payload }) =>
      payload.kind === "userInput" &&
      payload.toolName === "AskUserQuestion" &&
      !payload.sensitive &&
      payload.questions?.length
        ? [{ id: interactionId, prompt: payload.prompt, questions: payload.questions }]
        : [],
    );
  }

  return {
    async readUserQuestions(call, sessionId) {
      return sessions.run(call, "sessions.readUserQuestions", async () => {
        const { event } = await reads.readInteractions(call, sessionId, true);
        return { questions: ordinaryQuestions(event) };
      });
    },
    async answerUserQuestion(call, input) {
      const capability = "sessions.answerUserQuestion";
      return sessions.run(
        call,
        capability,
        async (ctx) => {
          const { target, event } = await reads.readInteractions(call, input.sessionId, true);
          const question = ordinaryQuestions(event).find(
            (entry) => entry.id === input.interactionId,
          );
          if (!question) return { status: "stale" as const };
          const answers: [string, string][] = [];
          const content: Record<string, unknown> = {};
          for (const [index, q] of question.questions.entries()) {
            const values = Object.hasOwn(input.answers, q.question)
              ? input.answers[q.question]
              : undefined;
            if (!values) continue;
            if (!q.multiSelect && values.length !== 1)
              throw new ExtensionError("invalid-input", "choose one answer for this question");
            answers.push([q.question, values.join(", ")]);
            content["answer_" + index] = q.multiSelect ? values : values[0];
            if (question.questions.length === 1) content.answer = content["answer_" + index];
          }
          if (!answers.length || answers.length !== Object.keys(input.answers).length)
            throw new ExtensionError(
              "invalid-input",
              "answer the questions currently shown in the task",
            );
          content.answers = Object.fromEntries(answers);
          ctx.signal?.throwIfAborted();
          const ack = await submit(call, capability, target, {
            ...input,
            answer: { action: "accept", content },
          });
          return { status: ack === "noop" ? ("stale" as const) : ("accepted" as const) };
        },
        input,
        { interactionKind: "userInput", choice: "answer" },
      );
    },
  };
}
