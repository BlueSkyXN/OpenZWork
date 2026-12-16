import {
  buildWebRemoteControlExternalQrUrl,
  parseWebRemoteControlExternalQrParams,
  webRemoteControlConnectionProfileMutationSchema,
} from "#src/web-remote-relay/index.js";

export const pairingUrl = buildWebRemoteControlExternalQrUrl({
  baseUrl: "https://phone.example/remote/",
  appVersion: "1.0.0",
  deviceSid: "device-example",
  passHash: "proof-example",
  timestamp: 1_700_000_000_000,
});
export const pairedDevice = parseWebRemoteControlExternalQrParams(new URL(pairingUrl).searchParams);
export const profileRemoval = webRemoteControlConnectionProfileMutationSchema.parse({
  kind: "remove",
  profileId: "example-profile",
});
