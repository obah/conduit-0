import { pool } from "../utils/db";
import { HashedSignUpInput, ListUsersQuery } from "./schema";

export type User = {
  id: string;
  email: string;
  createdAt: Date;
};

export type UserWithAuth = User & {
  passwordHash: string;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
};

export type CreateRefreshTokenInput = {
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
};

export type RefreshToken = CreateRefreshTokenInput & {
  id: string;
  revokedAt: Date | null;
  createdAt: Date;
};

export type RotateRefreshTokenResult =
  | { kind: "rotated"; token: RefreshToken }
  | { kind: "invalid" }
  | { kind: "expired" }
  | { kind: "reused" };

const PUBLIC_COLUMNS = `id, email, created_at AS "createdAt"`;

const AUTH_COLUMNS = `${PUBLIC_COLUMNS}, password_hash AS "passwordHash", failed_login_attempts AS "failedLoginAttempts", locked_until AS "lockedUntil"`;

const REFRESH_COLUMNS = `id, user_id AS "userId", family_id AS "familyId", token_hash AS "tokenHash", expires_at AS "expiresAt", revoked_at AS "revokedAt", created_at AS "createdAt"`;

export async function create(input: HashedSignUpInput): Promise<User> {
  const { rows } = await pool.query<User>(
    `INSERT INTO users (email, password_hash)
        VALUES ($1, $2)
        RETURNING ${PUBLIC_COLUMNS}`,
    [input.email, input.passwordHash],
  );

  const user = rows[0];
  if (!user) {
    throw new Error("Failed to create user: no row returned");
  }

  return user;
}

export async function findByEmail(
  email: string,
): Promise<UserWithAuth | undefined> {
  const { rows } = await pool.query<UserWithAuth>(
    `SELECT ${AUTH_COLUMNS} FROM users
        WHERE email = $1`,
    [email],
  );

  return rows[0];
}

export async function recordFailedLogin(
  id: string,
  maxAttempts: number,
  lockoutMinutes: number,
): Promise<void> {
  await pool.query(
    `UPDATE users
     SET failed_login_attempts = CASE
           WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1
           ELSE failed_login_attempts + 1
         END,
         locked_until = CASE
           WHEN (CASE
                   WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1
                   ELSE failed_login_attempts + 1
                 END) >= $2
             THEN now() + ($3 * interval '1 minute')
           ELSE NULL
         END
     WHERE id = $1`,
    [id, maxAttempts, lockoutMinutes],
  );
}

export async function resetFailedLogins(id: string): Promise<void> {
  await pool.query(
    `UPDATE users
     SET failed_login_attempts = 0,
         locked_until = NULL
     WHERE id = $1
       AND (failed_login_attempts > 0 OR locked_until IS NOT NULL)`,
    [id],
  );
}

export async function list(query: ListUsersQuery): Promise<User[]> {
  const { rows } = await pool.query<User>(
    `SELECT ${PUBLIC_COLUMNS} FROM users
    ORDER BY created_at, id
    LIMIT $1 OFFSET $2`,
    [query.limit, query.offset],
  );

  return rows;
}

export async function revokeToken(
  tokenId: string,
  expiresAt: Date,
): Promise<void> {
  await pool.query(
    `INSERT INTO revoked_tokens (token_id, expires_at)
     VALUES ($1, $2)
     ON CONFLICT (token_id) DO NOTHING`,
    [tokenId, expiresAt],
  );
}

export async function isTokenRevoked(tokenId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM revoked_tokens WHERE token_id = $1`,
    [tokenId],
  );

  return (rowCount ?? 0) > 0;
}

export async function pruneExpiredRevokedTokens(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM revoked_tokens WHERE expires_at < now()`,
  );

  return rowCount ?? 0;
}

export async function createRefreshToken({
  userId,
  familyId,
  tokenHash,
  expiresAt,
}: CreateRefreshTokenInput): Promise<RefreshToken> {
  const { rows } = await pool.query<RefreshToken>(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING ${REFRESH_COLUMNS}`,
    [userId, familyId, tokenHash, expiresAt],
  );

  const token = rows[0];
  if (!token) {
    throw new Error("Failed to create refresh token: no row returned");
  }

  return token;
}

export async function rotateRefreshToken(
  oldTokenHash: string,
  newTokenHash: string,
  newExpiresAt: Date,
): Promise<RotateRefreshTokenResult> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const { rows } = await client.query<RefreshToken>(
      `SELECT ${REFRESH_COLUMNS} FROM refresh_tokens
       WHERE token_hash = $1
       FOR UPDATE`,
      [oldTokenHash],
    );

    const existing = rows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      return { kind: "invalid" };
    }

    if (existing.revokedAt !== null) {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = now()
         WHERE family_id = $1 AND revoked_at IS NULL`,
        [existing.familyId],
      );
      await client.query("COMMIT");
      return { kind: "reused" };
    }

    if (existing.expiresAt <= new Date()) {
      await client.query("ROLLBACK");
      return { kind: "expired" };
    }

    await client.query(
      `UPDATE refresh_tokens
       SET revoked_at = now()
       WHERE id = $1`,
      [existing.id],
    );

    const inserted = await client.query<RefreshToken>(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING ${REFRESH_COLUMNS}`,
      [existing.userId, existing.familyId, newTokenHash, newExpiresAt],
    );

    const newToken = inserted.rows[0];
    if (!newToken) {
      throw new Error("Failed to rotate refresh token: no row returned");
    }

    await client.query("COMMIT");
    return { kind: "rotated", token: newToken };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function revokeRefreshToken(tokenHash: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE refresh_tokens
     SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash],
  );

  return (rowCount ?? 0) > 0;
}

export async function revokeAllUserRefreshTokens(
  userId: string,
): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE refresh_tokens
     SET revoked_at = now()
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );

  return rowCount ?? 0;
}

export async function pruneExpiredRefreshTokens(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM refresh_tokens WHERE expires_at < now()`,
  );

  return rowCount ?? 0;
}
