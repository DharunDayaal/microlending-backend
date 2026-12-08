import { resolve } from "node:path";
import { config } from "dotenv";
import { z } from "zod";

config({
  path: resolve(process.cwd(), ".env"),
});

// Empty strings in .env or the Vercel dashboard count as "not set".
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  // Required: the app cannot serve a single authenticated request without these.
  DATABASE_URL: z.url(),
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),

  SET_RATE_LIMIT: z.enum(["true", "false"]).default("false"),

  // Only the export feature needs these; it checks for them when used.
  SUPABASE_URL: optional(z.url()),
  SUPABASE_SERVICE_ROLE_KEY: optional(z.string()),
  EXPORT_WORKER_SECRET: optional(z.string()),
  EXPORT_BUCKET: z.string().min(1).default("exports"),
  EXPORT_MAX_XLSX_ROWS: z.coerce.number().int().positive().default(100000),
  EXPORT_MAX_CSV_ROWS: z.coerce.number().int().positive().default(300000),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail fast at boot with every problem listed, instead of a confusing error
  // on the first request that touches the missing value. Values are never printed.
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  throw new Error(`Invalid environment configuration:\n${problems}`);
}

export const {
  NODE_ENV,
  PORT,
  LOG_LEVEL,
  DATABASE_URL,
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  SET_RATE_LIMIT,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  EXPORT_WORKER_SECRET,
  EXPORT_BUCKET,
  EXPORT_MAX_XLSX_ROWS,
  EXPORT_MAX_CSV_ROWS,
} = parsed.data;
