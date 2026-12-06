import type { ModelSelection } from "@zcode/shared";
/** scheduler → main */
export type SchedulerToMainMessage =
  | {
      type: "cron-dispatch-request";
      automationId: string;
      runId: string;
      prompt: string;
      targetTaskId?: string;
      modelSelection?: ModelSelection;
      mode?: string;
      workspacePath: string;
      workspaceIdentity?: string;
    }
  | {
      type: "scheduler-log";
      level: "info" | "warn" | "error";
      message: string;
    };
/** main → scheduler */
export type MainToSchedulerMessage =
  | {
      type: "cron-dispatch-result";
      runId: string;
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      failureKind?: "transient" | "permanent" | "skipped"; // OpenZWork(OZ-F015)：同步调度协议类型声明。
    }
  | {
      type: "scheduler-dispose";
    }
  | {
      type: "scheduler-wake";
      automationId: string;
    };
//# sourceMappingURL=schedulerProtocol.d.ts.map
