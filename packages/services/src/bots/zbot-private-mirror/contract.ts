export type ZbotMirrorScope = {
  workspacePath: string;
  workspaceIdentity?: string;
  activeTaskId?: string | null;
};

export type ZbotDataDirectory = (workspacePath: string) => Promise<string | undefined>;
export type ZbotMirrorVerdict = "allowed" | "confirm" | "unavailable";

export interface ZbotPrivateTarget {
  brainId: string;
  binding: string;
  appId: string;
}
