import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { HttpError } from './http.js';

export const roles = ['viewer', 'commenter', 'editor', 'tutor', 'owner'] as const;
export type Role = typeof roles[number];
export type Queryable = Pick<Pool, 'query'> | PoolClient;
export const identity = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface Principal {
  userId: string;
  tenantId: string;
  jti: string;
  issuer: string;
  expiresAt: number;
}

export class JwtAuthority {
  private readonly key: Uint8Array;
  private readonly pool: Pool;
  private readonly issuer: string;
  private readonly audience: string;

  constructor(options: { secret: string | Uint8Array; pool: Pool; issuer?: string; audience?: string }) {
    this.key = typeof options.secret === 'string' ? Buffer.from(options.secret) : new Uint8Array(options.secret);
    if (this.key.byteLength < 32) throw new Error('JWT signing key must contain at least 32 bytes');
    this.pool = options.pool;
    this.issuer = options.issuer ?? 'fabric-electronics-lab';
    this.audience = options.audience ?? 'fabric-electronics';
  }

  // This method is an integration hook for a trusted identity issuer. HTTP clients
  // cannot mint tokens or self-assign roles through the control plane.
  issue(input: { userId: string; tenantId: string }, options: { expiresAt?: number; jti?: string } = {}) {
    if (!identity.test(input.userId) || !identity.test(input.tenantId)) throw new Error('Invalid JWT identity');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ tid: input.tenantId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer(this.issuer).setAudience(this.audience)
      .setSubject(input.userId).setJti(options.jti ?? randomUUID()).setIssuedAt(now)
      .setExpirationTime(options.expiresAt ?? now + 600).sign(this.key);
  }

  async verify(token: string, db: Queryable = this.pool): Promise<Principal> {
    let principal: Principal;
    try {
      if (token.length > 8192) throw new Error('JWT too large');
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'], typ: 'JWT', issuer: this.issuer, audience: this.audience,
        requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'jti', 'tid'],
        maxTokenAge: '1h',
      });
      const { sub, tid, jti, exp } = payload;
      if (typeof sub !== 'string' || typeof tid !== 'string' || typeof jti !== 'string' ||
          !identity.test(sub) || !identity.test(tid) || !identity.test(jti) || !Number.isSafeInteger(exp)) {
        throw new Error('Invalid identity claims');
      }
      principal = { userId: sub, tenantId: tid, jti, issuer: this.issuer, expiresAt: exp as number };
    } catch {
      throw new HttpError(401, 'unauthorized');
    }
    const revoked = await db.query('SELECT 1 FROM revoked_sessions WHERE issuer = $1 AND jti = $2',
      [principal.issuer, principal.jti]);
    if (revoked.rowCount) throw new HttpError(401, 'unauthorized');
    return principal;
  }

  async revoke(principal: Principal): Promise<void> {
    await this.pool.query(
      'INSERT INTO revoked_sessions (issuer, jti, expires_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT DO NOTHING',
      [principal.issuer, principal.jti, principal.expiresAt],
    );
  }
}
