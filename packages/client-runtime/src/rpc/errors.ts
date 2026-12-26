import type { ProtocolError } from "@gitgui/contracts";

export class GitGuiClientError extends Error {
  readonly code: string;
  readonly details: ProtocolError["details"];
  readonly requestId?: string;

  constructor(message: string, options: { code?: string; details?: ProtocolError["details"]; requestId?: string } = {}) {
    super(message);
    this.name = "GitGuiClientError";
    this.code = options.code ?? "client_error";
    this.details = options.details;
    this.requestId = options.requestId;
  }
}
