import { z } from "zod";

export const createTransferSchema = {
  body: z
    .strictObject({
      fromAccountId: z.uuid(),
      toAccountId: z.uuid(),
      amount: z
        .string()
        .regex(
          /^[1-9]\d{0,17}$/,
          "amount must be a positive integer string in minor units",
        ),
    })
    .refine((b) => b.fromAccountId !== b.toAccountId, {
      message: "cannot transfer to the same account",
    }),
};

export type CreateTransferBody = z.infer<typeof createTransferSchema.body>;
