export type TransferStatus = "pending" | "submitted" | "settled" | "failed";

export interface ProviderPayoutRequest {
  transferId: string;
  amount: string;
  currency: string;
  destination: unknown;
}

export interface ProviderPayoutResponse {
  providerRef: string;
  status: Extract<TransferStatus, "submitted" | "failed">;
  reason?: string;
}

export interface ProviderWebhookEvent {
  providerRef: string;
  transferId: string;
  status: Extract<TransferStatus, "settled" | "failed">;
  reason?: string;
}
