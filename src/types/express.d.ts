import type { Idem } from "../idempotency/repository";

declare global {
  namespace Express {
    interface Request {
      auth?: {
        userId: string;
        tokenId: string;
        expiresAt: Date;
        clientId?: string;
      };
      idempotency?: Idem;
    }
  }
}

export {};
