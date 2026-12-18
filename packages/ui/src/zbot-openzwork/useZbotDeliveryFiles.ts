import { useCallback, useEffect, useRef, useState } from "react";
import { resolveWorkspaceKey } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { getPathLeaf } from "@/lib/path.js";
import { requestWorkspacePathOpen } from "@/lib/workspacePathNavigation.js";
import type { IZbotService, ZbotDeliveryFile, ZbotDeliveryFiles } from "./contract.js";
import type { ZbotWorkspaceState } from "./useZbotWorkspace.js";

export function deliveryKey(file: ZbotDeliveryFile) {
  const { session } = file;
  return JSON.stringify([
    session.sourceServerId,
    resolveWorkspaceKey(session),
    session.sessionId,
    file.path,
  ]);
}

export function useZbotDeliveryFiles(state: ZbotWorkspaceState) {
  const { service, overview, taskService } = state;
  const { intl } = useZCodeIntl();
  const [snapshot, setSnapshot] = useState<{
    service: IZbotService;
    result: ZbotDeliveryFiles | null;
  }>();
  const latest = useRef<symbol | undefined>(undefined);
  // 点击是用户操作，刷新只替换文件列表。让最近一次点击消费最新核对结果，
  // 避免同一时刻到达的回合完成通知冲掉打开请求，或旧回执重复打开文件。
  const pending = useRef<((files: ZbotDeliveryFiles) => void) | undefined>(undefined);
  const read = useCallback(async () => {
    if (!service?.listDeliveryFiles) return;
    const id = Symbol();
    latest.current = id;
    let result: ZbotDeliveryFiles | null = null;
    try {
      result = await service.listDeliveryFiles();
    } catch {
      // 显示可手动刷新的错误状态，不沿用旧路径。
    }
    if (id !== latest.current) return;
    setSnapshot({ service, result });
    const open = pending.current;
    pending.current = undefined;
    if (result) open?.(result);
  }, [service]);

  useEffect(
    () => () => {
      pending.current = undefined;
    },
    [service, state.workspaceRemoteSessionId, overview?.enabled],
  );

  useEffect(() => {
    if (!overview?.enabled || !service?.listDeliveryFiles) return;
    const sessions = [overview.core?.session, ...(overview.companions ?? []).map((c) => c.session)];
    const subscriptions = sessions.flatMap((session) =>
      session && taskService
        ? [taskService.onDynamicTaskTerminalOutcome(session.sessionId)(() => void read())]
        : [],
    );
    void read();
    return () => {
      latest.current = undefined;
      for (const sub of subscriptions) sub.dispose();
    };
  }, [overview, read, service, taskService]);

  const preview = (file: ZbotDeliveryFile) => {
    const key = deliveryKey(file);
    pending.current = (result) => {
      const current = result.files.find((f) => deliveryKey(f) === key);
      if (!current) {
        toast(intl.formatMessage({ id: "zbot.files.missing" }), { variant: "warning" });
        return;
      }
      state.dismiss();
      state.enterMobileChat.current?.();
      requestWorkspacePathOpen({
        path: current.path,
        label: getPathLeaf(current.path),
        pathKind: "file",
        preferPreview: true,
        workspacePath: current.session.workspacePath,
        workspaceIdentity: current.session.workspaceIdentity,
        workspaceRemoteSessionId: state.isWebRemoteControl
          ? state.workspaceRemoteSessionId
          : undefined,
        serviceScope: state.isWebRemoteControl ? "workspace" : "base-local",
      });
    };
    void read();
  };
  return { data: snapshot?.service === service ? snapshot?.result : undefined, preview };
}
