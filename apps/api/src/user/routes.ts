import { Router } from "express";
import { authenticateToken } from "../middleware/require-auth";
import { validate } from "../middleware/validate";
import * as handlers from "./handlers";
import * as schemas from "./schema";

export const authRouter = Router();

authRouter.post(
  "/signup",
  validate(schemas.rawSignUpSchema),
  handlers.signUp,
);
authRouter.post("/login", validate(schemas.rawSignUpSchema), handlers.login);
authRouter.post(
  "/refresh",
  validate(schemas.refreshTokenSchema),
  handlers.refreshToken,
);

authRouter.use(authenticateToken);

authRouter.post("/logout", validate(schemas.logoutSchema), handlers.logout);

export const userRouter = Router();

userRouter.get("/", validate(schemas.listUsers), handlers.listUsers);
