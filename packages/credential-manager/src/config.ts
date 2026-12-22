import dotenv from "dotenv";
dotenv.config();

export type BackendKind = "local" | "vault" | "kms";

export const BACKEND = (process.env.CRED_BACKEND || "local") as BackendKind;
export const PORT = Number(process.env.PORT || 4000);
export const BIND_HOST = process.env.CRED_BIND_HOST || "127.0.0.1";
export const SERVICE_TOKEN = process.env.CRED_SERVICE_TOKEN || "";

export const VAULT_ADDR = process.env.VAULT_ADDR || "http://localhost:8200";
export const VAULT_TOKEN = process.env.VAULT_TOKEN || "";

const DEV_MASTER_KEY = "dev-only-change-me-please-32+chars!!";
export const MASTER_KEY = process.env.MASTER_KEY || DEV_MASTER_KEY;

export function validServiceToken(): boolean {
  return /^[A-Za-z0-9_-]{32,}$/.test(SERVICE_TOKEN);
}

export function validateConfig(): void {
  if (!validServiceToken()) throw new Error("Set CRED_SERVICE_TOKEN to a randomly generated secret of at least 32 characters.");
  if (!["local", "vault", "kms"].includes(BACKEND)) throw new Error("CRED_BACKEND must be local, vault, or kms.");
  if (BACKEND === "local" && (MASTER_KEY.length < 32 || MASTER_KEY === DEV_MASTER_KEY || MASTER_KEY === SERVICE_TOKEN)) {
    throw new Error("Set MASTER_KEY to a strong local encryption key distinct from CRED_SERVICE_TOKEN.");
  }
}

export const AWS_REGION = process.env.AWS_REGION || "us-east-1";
export const AWS_KMS_KEY_ARN_PREFIX = process.env.AWS_KMS_KEY_ARN_PREFIX || "";
