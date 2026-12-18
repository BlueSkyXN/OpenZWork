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
      <TabsList
        className={
          "grid h-auto w-full min-w-0 gap-1 group-data-horizontal/tabs:h-auto bg-secondary " +
          (grantService ? "grid-cols-2 @min-[600px]:grid-cols-4" : "grid-cols-3")
        }
      >
        {sections.map((name) => (
          <TabsTrigger
            key={name}
            value={name}
            data-testid={"zbot-tab-" + name}
            className="h-auto min-h-8 min-w-0 data-active:shadow-xs whitespace-normal break-words px-1 text-center compact-web:min-h-10"
          >
            {intl.formatMessage({ id: "zbot.tabs." + name })}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="soul" className="min-w-0">
        <ZbotSoulForm service={service} />
        <div className="flex justify-end px-2 pb-2">
          <Button
            variant="outline"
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
      <TabsContent value="models" className="min-w-0">
        <ZbotModelForm service={service} modelSelectionService={modelSelectionService} />
      </TabsContent>
      <TabsContent value="automatic" className="min-w-0">
        <ZbotAutomaticForm service={service} />
      </TabsContent>
      {grantService && (
        <TabsContent value="grants" className="min-w-0">
          <ZbotGrantForm service={grantService} />
        </TabsContent>
      )}
    </Tabs>
  );
}
