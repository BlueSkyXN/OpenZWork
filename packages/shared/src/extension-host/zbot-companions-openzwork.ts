import { z } from "zod";
import { zbotBindingSchema } from "../app-control/contract.js";
const botId = z.string().uuid();
const sessionMode = z.enum(["build", "guarded", "yolo"]);
export const zbotCompanionFormSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().max(4000),
  projectId: z.string().min(1).nullable(),
  model: z.string().max(512),
  mode: sessionMode,
  bindings: z.array(zbotBindingSchema).max(8),
});
export type ZbotCompanionForm = z.infer<typeof zbotCompanionFormSchema>;
const selected = { id: botId, revision: z.string().uuid() };
export const zbotCompanionCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("experiment"), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("create"), id: botId, form: zbotCompanionFormSchema }),
  z.strictObject({ kind: z.literal("edit"), ...selected, form: zbotCompanionFormSchema }),
  z.strictObject({ kind: z.literal("pause"), ...selected }),
  z.strictObject({ kind: z.literal("resume"), ...selected }),
  z.strictObject({ kind: z.literal("remove"), ...selected, eraseName: z.string().optional() }),
  z.strictObject({ kind: z.literal("open"), id: botId }),
  z.strictObject({
    kind: z.literal("reassign"),
    plan: z.string().min(1),
    to: z.union([botId, z.literal("core")]),
  }),
  z.strictObject({ kind: z.literal("plan"), plan: z.string().min(1), enabled: z.boolean() }),
]);
export type ZbotCompanionCommand = z.infer<typeof zbotCompanionCommandSchema>;
export interface ZbotCompanions {
  enabled: boolean;
  unreadableBots?: { id: string; name: string; revision: string }[];
  bots: (ZbotCompanionForm & {
    id: string;
    session: string;
    state: string;
    revision: string;
    workspace: string;
  })[];
  models: string[];
  projects: { id: string; name: string }[];
  plans: {
    id: string;
    title: string;
    ownerId: string | null;
    originalBot: string;
    ownerName?: string | null;
    originalName?: string | null;
    originalSession: string;
    enabled: boolean;
    status: string;
  }[];
}
