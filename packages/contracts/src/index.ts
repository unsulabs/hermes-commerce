export const API_VERSION = "v1";
export { commerce, type Proposal, type CommerceCommand } from "./comercio.js";
export const APP_VERSION = "0.4.0";
export interface ApiError {
  code: string;
  message: string;
  requestId: string;
  retryable: boolean;
}
export interface SystemStatus {
  application: "Hermes Commerce";
  version: string;
  apiVersion: "v1";
  environment: "development" | "test" | "production";
  capabilities: {
    identity: boolean;
    persistence: boolean;
    sales: boolean;
    extraction: boolean;
    assistant: boolean;
  };
}
export interface SyntheticCatalog {
  synthetic: true;
  products: ReadonlyArray<{
    id: string;
    name: string;
    group: string;
    priceCentsPerKg: string;
  }>;
}
export const syntheticCatalog: SyntheticCatalog = {
  synthetic: true,
  products: [
    {
      id: "synthetic-res",
      name: "Beef steak · sample",
      group: "Beef",
      priceCentsPerKg: "18000",
    },
    {
      id: "synthetic-chorizo",
      name: "Chorizo · sample",
      group: "Chorizo",
      priceCentsPerKg: "10000",
    },
  ],
};
// C04 verifies transport, not a business catalog or stock balance.
export const systemStatusSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "application",
    "version",
    "apiVersion",
    "environment",
    "capabilities",
  ],
  properties: {
    application: { const: "Hermes Commerce" },
    version: { type: "string" },
    apiVersion: { const: "v1" },
    environment: { enum: ["development", "test", "production"] },
    capabilities: {
      type: "object",
      additionalProperties: false,
      required: ["identity", "persistence", "sales", "extraction", "assistant"],
      properties: Object.fromEntries(
        ["identity", "persistence", "sales", "extraction", "assistant"].map(
          (k) => [
            k,
            { type: "boolean" },
          ],
        ),
      ),
    },
  },
} as const;
