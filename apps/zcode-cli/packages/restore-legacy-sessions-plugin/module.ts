export const legacySessionRestoreModule = {
  id: "legacy-session-restore",
  requires: [],
  provides: ["legacy-session-restore"],
  publicEntrypoints: [
    "contract.ts",
    "skills/restore-legacy-sessions/scripts/scan-legacy-sessions.mjs",
    "skills/restore-legacy-sessions/scripts/restore-conversation.mjs",
  ],
} as const;
