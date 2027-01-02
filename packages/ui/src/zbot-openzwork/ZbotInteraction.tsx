import { useCallback, useEffect, useRef, useState } from "react";
import { useComposerClientNamespace } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveComposerScope, type ComposerScope } from "@/v4/composer/composerDraftStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import {
  useConversationProjection,
  useMobilePlanReconciliation,
} from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import type { ZbotSessionRef } from "@/zbot-openzwork/contract.js";

/** 原会话卡片能在这里显示的交互；workspaceHookReview 只能在设置的 Hooks 里信任。 */
const INLINE_KINDS = new Set(["permission", "userInput", "pluginInstall"]);

interface ZbotInteractionProps {
  session: ZbotSessionRef;
  isWebRemoteControl?: boolean;
  /** 这条会话已没有待处理交互时调用一次，让面板重新读取待处理列表和侧栏数量。 */
  onSettled?: () => unknown;
}

/**
 * 在 Zbot 里就地处理原会话的审批和提问。按分屏的方式为目标会话挂一条数据面（同一工作区共用
 * 连接），复用原会话的交互卡片；本人点了才写回原会话，Zbot 不代答、不代批。
 */
export function ZbotInteraction({ session, isWebRemoteControl, onSettled }: ZbotInteractionProps) {
  const { intl } = useZCodeIntl();
  return (
    <V4PaneConversationProvider
      forceUnscoped={!isWebRemoteControl && !session.workspaceIdentity?.trim()}
      scope={{
        workspacePath: session.workspacePath,
        ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
      }}
      sessionId={session.sessionId}
      unavailableFallback={
        <p className="px-2 py-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "zbot.interaction.unavailable" })}
        </p>
      }
    >
      <ZbotInteractionBody
        session={session}
        {...(isWebRemoteControl ? { isWebRemoteControl: true } : {})}
        {...(onSettled ? { onSettled } : {})}
      />
    </V4PaneConversationProvider>
  );
}

function ZbotInteractionBody({ session, isWebRemoteControl, onSettled }: ZbotInteractionProps) {
  const { intl } = useZCodeIntl();
  const { layer, remoteSessionId } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  useEffect(() => {
    const next = layer.acquire(session.sessionId);
    setLease(next);
    return () => {
      setLease(null);
      next.release();
    };
  }, [layer, session.sessionId]);
  const state = useConversationProjection(lease);
  const handlePlanAccepted = useMobilePlanReconciliation(
    lease,
    session.sessionId,
    isWebRemoteControl,
    session.workspaceIdentity?.trim() || session.workspacePath,
  );
  const { projectService } = useBaseWorkspaceServices();
  const clientNamespace = useComposerClientNamespace();
  // 与会话面板相同：本人选「始终允许」这类授权时，按原会话所属项目记住最近的选择。
  const resolveRecentScope = useCallback(
    async (taskId: string): Promise<ComposerScope> => {
      const scope = resolveComposerScope(null, session.workspaceIdentity, clientNamespace);
      if (!projectService) return scope;
      const { projectId } = await projectService.resolveSessionDirectories(
        {
          workspacePath: session.workspacePath,
          ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
          taskId,
        },
        scope.hostId,
      );
      return { ...scope, projectId };
    },
    [clientNamespace, projectService, session.workspaceIdentity, session.workspacePath],
  );

  // 首次 acquire 之前投影也返回 closed，仅已取得的租约能报告真实断连。
  const unavailable = lease !== null && (state.status === "error" || state.status === "closed");
  const snapshot =
    !unavailable && state.snapshot?.sessionId === session.sessionId ? state.snapshot : null;
  const pendingCount = snapshot?.pendingInteractions.length;
  const inlineCount = snapshot?.pendingInteractions.filter((interaction) =>
    INLINE_KINDS.has(interaction.payload.kind),
  ).length;
  // 修复原因：Host 的待处理列表只在读取总览时生成，就地处理完不会自己更新，外层条目和侧栏数量
  // 一直留着。这条会话的待处理清空时（含展开时就已清空）通知面板重读一次。
  const settled = useRef(false);
  useEffect(() => {
    if (pendingCount === undefined) return;
    if (pendingCount > 0) {
      settled.current = false;
    } else if (!settled.current) {
      settled.current = true;
      void onSettled?.();
    }
  }, [onSettled, pendingCount]);

  if (!snapshot)
    return (
      <p className="px-2 py-2 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({
          id: unavailable ? "zbot.interaction.unavailable" : "zbot.interaction.loading",
        })}
      </p>
    );
  if (!snapshot.pendingInteractions.length)
    return (
      <p
        className="px-2 py-2 text-ui-sm text-foreground-subtle"
        data-testid="zbot-interaction-done"
      >
        {intl.formatMessage({ id: "zbot.interaction.none" })}
      </p>
    );
  // 只剩工作区 Hook 信任这类不能在卡片里处理的交互：提示到原会话处理，不留空白。
  if (!inlineCount)
    return (
      <p
        className="px-2 py-2 text-ui-sm text-foreground-subtle"
        data-testid="zbot-interaction-elsewhere"
      >
        {intl.formatMessage({ id: "zbot.interaction.elsewhere" })}
      </p>
    );
  return (
    <div className="flex flex-col gap-2" data-testid="zbot-interaction">
      {/* 修复原因：Zbot 卡片与主 SessionPane 可能挂载同一会话；标记为辅助交互面，防止收起/卸载时误删主窗格的 Hook 审核通道绑定并避免重复系统通知。 */}
      <V4InteractionDialogs
        sessionId={session.sessionId}
        workspacePath={session.workspacePath}
        {...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {})}
        {...(isWebRemoteControl ? { isWebRemoteControl: true } : {})}
        remoteSessionId={remoteSessionId ?? undefined}
        onPlanInteractionAccepted={isWebRemoteControl ? handlePlanAccepted : undefined}
        snapshot={snapshot}
        resolveRecentScope={resolveRecentScope}
        auxiliarySurface
      />
    </div>
  );
}
