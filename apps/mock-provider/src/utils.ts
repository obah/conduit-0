export const err = (code: string, message: string) => ({
  error: { code, message },
});

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
