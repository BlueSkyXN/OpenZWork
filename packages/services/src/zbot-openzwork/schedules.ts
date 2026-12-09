import { resolveWorkspaceKey } from "@zcode/shared";
import { normalizeZbotSchedule, type AdjustZbotSchedule } from "#src/zbot-openzwork/cadence.js";
import type { ZbotStore } from "#src/zbot-openzwork/store.js";
import { ZCodeV4CommandRejectedError } from "#src/zcode-agent/zcodeV4HostCommand.js";

export class ZbotScheduleSkipped extends Error {
  constructor(readonly reason: "disabled" | "unbound" | "limit" | "interval") {
    super("zbot.schedule." + reason);
  }
}

interface ScheduleTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  targetTaskId?: string;
}

interface ScheduleRun {
  automationId: string;
  runId: string;
  title: string;
  scheduledAt: number | null;
  trigger: "manual" | "schedule";
}

export interface ZbotSchedulePort {
  adjustSchedule: AdjustZbotSchedule;
  prepare(
    target: ScheduleTarget,
    claimedAt?: number,
  ): Promise<
    | {
        checkEnabled(run: ScheduleRun): Promise<void>;
        submit(run: ScheduleRun, send: () => Promise<unknown>): Promise<void>;
      }
    | undefined
  >;
}

/** 只交给桌面本机派发器和计划管理器，不注册为可远程调用的服务。 */
export function createZbotSchedulePort(deps: {
  storeIfPresent(): Promise<ZbotStore | undefined>;
  source(): string | undefined;
  enabled(): Promise<boolean>;
  changed(): void;
  now(): number;
}): ZbotSchedulePort {
  function member(store: ZbotStore, target: ScheduleTarget) {
    const source = deps.source();
    if (!source || !target.targetTaskId) return undefined;
    const assistant = store.findAssistantBySession(source, target.targetTaskId);
    return assistant?.session &&
      resolveWorkspaceKey(assistant.session) === resolveWorkspaceKey(target)
      ? assistant.id
      : undefined;
  }
  async function owner(target: ScheduleTarget, claimedAt = deps.now()) {
    if (!target.targetTaskId) return undefined;
    const store = await deps.storeIfPresent();
    const source = deps.source();
    if (source && store?.companions.blocksClaim(source, target, claimedAt))
      throw new ZbotScheduleSkipped("unbound");
    const id = store && member(store, target);
    return store && id ? { store, id } : undefined;
  }
  return {
    async adjustSchedule(target, input) {
      const found = await owner(target);
      if (!found) return input;
      if (!(await deps.enabled())) throw new ZbotScheduleSkipped("disabled");
      if (member(found.store, target) !== found.id) throw new ZbotScheduleSkipped("unbound");
      return normalizeZbotSchedule(input, found.store.automatic.settings().minimumIntervalMinutes);
    },
    async prepare(target, claimedAt) {
      const found = await owner(target, claimedAt);
      if (!found) return undefined;
      const { store, id } = found;
      async function checkEnabled(run: ScheduleRun) {
        const enabled = await deps.enabled();
        if (member(store, target) !== id) throw new ZbotScheduleSkipped("unbound");
        if (!enabled) {
          if (run.trigger === "schedule" && run.scheduledAt !== null) {
            store.automatic.beginSchedule(
              { ...run, scheduledAt: run.scheduledAt },
              false,
              deps.now(),
            );
            deps.changed();
          }
          throw new ZbotScheduleSkipped("disabled");
        }
      }
      return {
        checkEnabled,
        async submit(run, send) {
          await checkEnabled(run);
          if (run.trigger === "manual") {
            await send();
            return;
          }
          if (run.scheduledAt === null || !Number.isSafeInteger(run.scheduledAt))
            throw new Error("Missing scheduled time for Zbot run");
          const admission = store.automatic.beginSchedule(
            { ...run, scheduledAt: run.scheduledAt },
            true,
            deps.now(),
          );
          deps.changed();
          if (admission !== "allowed") throw new ZbotScheduleSkipped(admission);
          try {
            await send();
          } catch (error) {
            // sendText 明确未接纳才退款。传输中断和携带已接纳结果的错误保留预占。
            if (
              error instanceof ZCodeV4CommandRejectedError &&
              error.commandType === "sendText" &&
              (error.ack.status === "rejected" || error.ack.status === "stale") &&
              error.ack.result?.type !== "inputAccepted"
            ) {
              store.automatic.rejectSchedule(run.runId);
              deps.changed();
            }
            throw error;
          }
        },
      };
    },
  };
}
