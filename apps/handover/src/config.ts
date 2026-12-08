import { z } from "zod";
import { serviceEnv } from "@lib/platform";

/** Unset, or left empty in an env file. */
const optional = z
  .string()
  .optional()
  .transform((value) => value || undefined);

const FILES_S3 = [
  "FILES_S3_ENDPOINT",
  "FILES_S3_REGION",
  "FILES_S3_BUCKET",
  "FILES_S3_ACCESS_KEY_ID",
  "FILES_S3_SECRET_ACCESS_KEY",
] as const;

export const handoverEnv = serviceEnv
  .extend({
    PORT: z.coerce.number().int().default(3003),
    /** Development only: seconds of every contest window (refused in production). */
    CLAIM_CONTEST_SECONDS_OVERRIDE: z.string().optional(),
    /**
     * The private bucket of the envelopes' files (any S3 storage), and its keys. All of them, or none: no file can then
     * be added. The same bucket wherever the same database is used: any of them erases the files of the others.
     */
    FILES_S3_ENDPOINT: optional,
    FILES_S3_REGION: optional,
    FILES_S3_BUCKET: optional,
    FILES_S3_ACCESS_KEY_ID: optional,
    FILES_S3_SECRET_ACCESS_KEY: optional,
    /** Encrypted files one account may keep, and everyone together (Supabase Free holds 1 GB). */
    FILES_ACCOUNT_MAX_MB: z.coerce.number().int().min(1).default(200),
    FILES_TOTAL_MAX_MB: z.coerce.number().int().min(1).default(900),
  })
  .refine(
    (env) => new Set(FILES_S3.map((name) => env[name] !== undefined)).size < 2,
    { message: `Set all of ${FILES_S3.join(", ")}, or none` },
  );
