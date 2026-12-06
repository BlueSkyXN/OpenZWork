// Window Host 侧实现入口，由 @zcode/services/node 转出。
export {createZbotCompanionManager} from "./zbot-companion-manager-openzwork.js";
export { createNativeZbotDispatch } from "./zbot-native-dispatch-openzwork.js";
export { normalizeZbotSchedule, type AdjustZbotSchedule } from "./zbot-cadence-openzwork.js";
export { ZbotRunBudget } from "./zbot-budget-openzwork.js";
export { authorizeZbotSchedule, reserveZbotSchedule, ZbotScheduleSkipped } from "./zbot-schedule-openzwork.js"; // OpenZWork(OZ-F015)
export { checkZbotCronDispatch, createWindowZbotHostHolder } from "./zbot-host-runtime-openzwork.js"; // OpenZWork(OZ-F015)
export {
  createWindowHostExtensions,
  type WindowHostExtensions,
  type WindowHostExtensionsDeps,
} from "#src/extensions/windowHostExtensions.js";
export {
  createCapabilityHandlers,
  createCapabilityGateway,
  type CapabilityBackends,
  type CapabilityCallContext,
  type CapabilityHandler,
  type CapabilityHandlerMap,
} from "#src/extensions/capabilityGateway.js";
