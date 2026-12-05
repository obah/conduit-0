export type TransferStatus = "pending" | "submitted" | "settled" | "failed";

export type ProviderPayoutStatus = "processing" | "paid" | "failed";

export type ProviderPayout = {
  id: string;
  reference: string;
  amount: string;
  currency: string;
  destination: Record<string, unknown>;
  status: ProviderPayoutStatus;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
};

export type ProviderEventType =
  | "payout.processing"
  | "payout.paid"
  | "payout.failed";

export type ProviderEvent = {
  id: string;
  type: ProviderEventType;
  created_at: string;
  data: ProviderPayout;
};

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
