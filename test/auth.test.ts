import request from "supertest";
import { beforeEach, afterAll, describe, it, expect } from "vitest";
import { createApp } from "../src/app";
import { pool } from "../src/utils/db";

const app = createApp();

beforeEach(async () => {
  await pool.query(
    "TRUNCATE refresh_tokens, revoked_tokens, accounts, customers, users RESTART IDENTITY CASCADE",
  );
});

afterAll(() => pool.end());

describe("auth", () => {
  it("signs up a user and returns access + refresh tokens without exposing passwordHash", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: "ada@example.com", password: "password123" })
      .expect(201);

    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.refreshToken).toEqual(expect.any(String));
    expect(res.body.tokenType).toBe("Bearer");
    expect(res.body.expiresIn).toBe(900);
    expect(res.body.user.email).toBe("ada@example.com");
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  it("rejects duplicate signup email with 409", async () => {
    await request(app)
      .post("/api/auth/signup")
      .send({ email: "dup@example.com", password: "password123" })
      .expect(201);

    await request(app)
      .post("/api/auth/signup")
      .send({ email: "dup@example.com", password: "password456" })
      .expect(409);
  });

  it("logs in with valid credentials and returns access + refresh tokens", async () => {
    await request(app)
      .post("/api/auth/signup")
      .send({ email: "login@example.com", password: "password123" })
      .expect(201);

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "login@example.com", password: "password123" })
      .expect(200);

    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.refreshToken).toEqual(expect.any(String));
    expect(res.body.user.email).toBe("login@example.com");
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  it("rejects wrong passwords with 401 and locks out with 429 after 5 failed attempts", async () => {
    await request(app)
      .post("/api/auth/signup")
      .send({ email: "lock@example.com", password: "password123" })
      .expect(201);

    for (let i = 0; i < 5; i++) {
      await request(app)
        .post("/api/auth/login")
        .send({ email: "lock@example.com", password: "wrongpassword" })
        .expect(401);
    }

    await request(app)
      .post("/api/auth/login")
      .send({ email: "lock@example.com", password: "password123" })
      .expect(429);
  });

  it("rotates refresh tokens and revokes the entire family on reuse", async () => {
    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ email: "refresh@example.com", password: "password123" })
      .expect(201);

    const firstRefresh: string = signup.body.refreshToken;

    const refreshed = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: firstRefresh })
      .expect(200);

    const secondRefresh: string = refreshed.body.refreshToken;
    expect(secondRefresh).not.toBe(firstRefresh);
    expect(refreshed.body.accessToken).toEqual(expect.any(String));

    // New access token works on protected routes
    await request(app)
      .get("/api/users")
      .set("Authorization", `Bearer ${refreshed.body.accessToken}`)
      .expect(200);

    // Replaying the already-rotated first refresh token triggers reuse detection
    await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: firstRefresh })
      .expect(401);

    // Entire family is now revoked, so the newer second refresh token is also rejected
    await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: secondRefresh })
      .expect(401);
  });

  it("rejects protected routes without a valid bearer token", async () => {
    const missing = await request(app).get("/api/users").expect(401);
    expect(missing.headers["www-authenticate"]).toBe("Bearer");

    const invalid = await request(app)
      .get("/api/customers")
      .set("Authorization", "Bearer not-a-real-jwt")
      .expect(401);
    expect(invalid.headers["www-authenticate"]).toBe("Bearer");
  });

  it("revokes both access and refresh tokens on logout", async () => {
    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ email: "logout@example.com", password: "password123" })
      .expect(201);

    const { accessToken, refreshToken } = signup.body as {
      accessToken: string;
      refreshToken: string;
    };

    await request(app)
      .post("/api/auth/logout")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ refreshToken })
      .expect(204);

    await request(app)
      .get("/api/customers")
      .set("Authorization", `Bearer ${accessToken}`)
      .expect(401);

    await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken })
      .expect(401);
  });

  it("handles the full flow: signup -> login -> refresh -> reuse old token -> logout", async () => {
    // 1. Signup
    await request(app)
      .post("/api/auth/signup")
      .send({ email: "flow@example.com", password: "password123" })
      .expect(201);

    // 2. Login
    const loginRes = await request(app)
      .post("/api/auth/login")
      .send({ email: "flow@example.com", password: "password123" })
      .expect(200);

    const firstRefresh: string = loginRes.body.refreshToken;

    // 3. Refresh -> rotates refresh token and issues a working access token
    const refreshRes = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: firstRefresh })
      .expect(200);

    const secondAccess: string = refreshRes.body.accessToken;
    const secondRefresh: string = refreshRes.body.refreshToken;
    expect(secondRefresh).not.toBe(firstRefresh);

    await request(app)
      .get("/api/users")
      .set("Authorization", `Bearer ${secondAccess}`)
      .expect(200);

    // 4. Reuse old refresh token -> rejected and revokes the whole family
    await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: firstRefresh })
      .expect(401);

    await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: secondRefresh })
      .expect(401);

    // 5. Logout -> revokes the active access token immediately
    await request(app)
      .post("/api/auth/logout")
      .set("Authorization", `Bearer ${secondAccess}`)
      .expect(204);

    await request(app)
      .get("/api/users")
      .set("Authorization", `Bearer ${secondAccess}`)
      .expect(401);
  });
});
