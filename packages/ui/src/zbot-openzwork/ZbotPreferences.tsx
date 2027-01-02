import { Button } from "@/components/ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import type { IZbotService, IZbotGrantService, IModelSelectionService } from "./contract.js";
import { ZbotAutomaticForm } from "./ZbotAutomaticForm.js";
import { ZbotGrantForm } from "./ZbotGrantForm.js";
import { ZbotModelForm } from "./ZbotModelForm.js";
import { ZbotSoulForm } from "./ZbotSoulForm.js";

/** 工作台快捷设置与设置页共用表单、校验及 Host。 */
export function ZbotPreferences({
  service,
  modelSelectionService,
  grantService,
  close,
}: {
  service: IZbotService;
  modelSelectionService?: IModelSelectionService;
  grantService?: IZbotGrantService;
  close?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const tabs = useTabStoreApi();
  const sections = ["soul", "models", "automatic", ...(grantService ? ["grants"] : [])];
  return (
    <Tabs
      defaultValue="soul"
      data-testid="zbot-preferences-form"
      className="@container min-w-0 gap-3"
    >
      {/* 修复原因：TabsList 使用 bg-secondary 且 TabsTrigger 默认暗色激活态依赖未定义的 muted/input 透明叠加，改用显式语义表面令牌保证深浅主题对比度。 */}
      <TabsList
        className={
          "grid h-auto w-full min-w-0 gap-1 rounded-lg border border-border bg-surface p-1 group-data-horizontal/tabs:h-auto " +
          (grantService ? "grid-cols-2 @min-[600px]:grid-cols-4" : "grid-cols-3")
        }
      >
        {sections.map((name) => (
          <TabsTrigger
            key={name}
            value={name}
            data-testid={"zbot-tab-" + name}
            className="h-auto min-h-8 min-w-0 whitespace-normal break-words px-2 py-1 text-center text-ui-sm text-foreground-subtle hover:text-foreground data-[state=active]:border-border data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none dark:data-[state=active]:border-border dark:data-[state=active]:bg-card compact-web:min-h-10"
          >
            {intl.formatMessage({ id: "zbot.tabs." + name })}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="soul" className="min-w-0 rounded-xl border border-border bg-card p-4">
        <ZbotSoulForm service={service} />
        <div className="mt-4 flex justify-end border-t border-border pt-3">
          <Button
            variant="outline"
            size="lg"
            data-testid="zbot-open-memory"
            onClick={() => {
              close?.();
              setPendingSettingsSection("memory");
              tabs.getState().openSettingsTab();
            }}
          >
            {intl.formatMessage({ id: "zbot.companion.memory" })}
          </Button>
        </div>
      </TabsContent>
      <TabsContent value="models" className="min-w-0 rounded-xl border border-border bg-card p-4">
        <ZbotModelForm service={service} modelSelectionService={modelSelectionService} />
      </TabsContent>
      <TabsContent
        value="automatic"
        className="min-w-0 rounded-xl border border-border bg-card p-4"
      >
        <ZbotAutomaticForm service={service} />
      </TabsContent>
      {grantService && (
        <TabsContent value="grants" className="min-w-0 rounded-xl border border-border bg-card p-4">
          <ZbotGrantForm service={grantService} />
        </TabsContent>
      )}
    </Tabs>
  );
}
