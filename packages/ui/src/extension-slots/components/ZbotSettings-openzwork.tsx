import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZbotCompanionSettings } from "./ZbotCompanions-openzwork.js";
import { ZbotDispatchSettings } from "./ZbotDispatchSettings-openzwork.js";
import { ZbotRunSettings } from "./ZbotRunSettings-openzwork.js";

/**
 * 插件详情页「权限」之后的「Zbot 设置」：自动运行、派工前确认、小 bot（实验）。
 * 标题沿用详情页分区样式（text-ui-lg + border-b），只在已授予会话权限时由权限区块渲染。
 */
export function ZbotSettings() {
  const { intl } = useZCodeIntl();
  return (
    <section data-zbot-settings className="mt-8 min-w-0">
      <div className="border-b border-border pb-2">
        <h2 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "zbot.settings.title" })}
        </h2>
      </div>
      <div className="mt-4 grid min-w-0 gap-8">
        <ZbotRunSettings />
        <ZbotDispatchSettings />
        <ZbotCompanionSettings />
      </div>
    </section>
  );
}
