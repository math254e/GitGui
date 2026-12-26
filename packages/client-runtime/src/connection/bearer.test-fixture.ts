import { EnvironmentId } from "@gitgui/contracts/environment";
import { BearerConnectionProfile } from "./catalog.ts";
import { BearerConnectionTarget } from "./model.ts";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
export const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
};

export const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Desk",
  connectionId: "bearer:lan",
});
export const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: ENVIRONMENT_ID,
  label: BEARER_TARGET.label,
  ...ENDPOINT,
});
