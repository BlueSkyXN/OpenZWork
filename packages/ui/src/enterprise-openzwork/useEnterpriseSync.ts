import { useCallback, useEffect, useRef, useState } from "react";
import type { EnterpriseSyncState, IEnterpriseSyncService, Message } from "./contract.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function useEnterpriseMessage(): Message {
  const { intl } = useZCodeIntl();
  return (key, values) => intl.formatMessage({ id: "enterprise." + key }, values);
}

export function errorText(t: Message, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  const code =
    /\benterprise\.(url|invalid|auth|http|network|timeout|size|credentials|storage|disconnected|stale|unsupported|skill|dependency|source-changed|partial)\b/.exec(
      reason,
    );
  return t("error." + (code?.[1] ?? "unknown"));
}

export function useEnterpriseSync(service: IEnterpriseSyncService) {
  const [state, setState] = useState<EnterpriseSyncState>();
  const [issue, setIssue] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const { broadcastService } = useServices();
  const [readFailed, setReadFailed] = useState(false);
  const operations = useRef({ generation: 0, writing: false, invalidated: false });
  const read = useCallback(() => {
    const active = operations.current;
    if (active.writing) {
      active.invalidated = true;
      return;
    }
    const operation = ++active.generation;
    void service
      .getState()
      .then((next) => {
        if (active.generation !== operation) return;
        setReadFailed(false);
        setState(next);
      })
      .catch(() => {
        if (operation === active.generation) setReadFailed(true);
      });
  }, [service]);
  useEffect(() => {
    setState(undefined);
    setNotice("");
    setIssue(undefined);
    const active = operations.current;
    active.writing = false;
    active.invalidated = false;
    setReadFailed(false);
    setBusy(false);
    read();
    window.addEventListener("focus", read);
    const subscription = broadcastService?.onMessage((message) => {
      if (message.channel === "state:enterprise-resources") read();
    });
    return () => {
      active.generation++;
      window.removeEventListener("focus", read);
      subscription?.dispose();
    };
  }, [read, broadcastService]);

  const run = async (task: () => Promise<EnterpriseSyncState | void>, success = "") => {
    const active = operations.current;
    if (active.writing) return false;
    const operation = ++active.generation;
    active.writing = true;
    setBusy(true);
    setIssue(undefined);
    setNotice("");
    try {
      const next = await task();
      if (operation !== active.generation) return false;
      if (next) {
        setReadFailed(false);
        setState(next);
      }
      if (!next?.lastError) setNotice(success);
      return true;
    } catch (error) {
      if (operation === active.generation) setIssue(error);
      return false;
    } finally {
      if (operation === active.generation) {
        active.writing = false;
        setBusy(false);
        // 写入期间其他窗口仍可能切换来源，完成后再读一次合并收到的通知。
        if (active.invalidated) {
          active.invalidated = false;
          read();
        }
      }
    }
  };
  return { state, busy, notice, issue: readFailed ? "enterprise.storage" : issue, run };
}
