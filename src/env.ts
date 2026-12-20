export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  HEVY_CLIENT_ID: string;
  HEVY_CLIENT_SECRET: string;
  /** 32 bytes, base64; AES-GCM key for stored Hevy tokens. */
  TOKEN_KEY: string;
  SESSION_KEY: string;
  APP_URL: string;
}
