import { z } from 'zod';

const optionalEnv = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value: unknown) => (value === '' ? undefined : value), schema.optional());

const optionalBoolean = z.preprocess((value: unknown) => {
  if (value === '' || value === undefined || value === null) {
    return undefined;
  }
  if (value === true || value === 'true') {
    return true;
  }
  if (value === false || value === 'false') {
    return false;
  }
  return value;
}, z.boolean().optional());

const appEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  API_PREFIX: z.string().min(1).default('api'),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    ),
});

const databaseEnvSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
});

const redisEnvSchema = z.object({
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
});

// AUTH
const authEnvSchema = z.object({
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(1),
  AUTH_COOKIE_SECURE: optionalBoolean,
  AUTH_COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  AUTH_COOKIE_DOMAIN: optionalEnv(z.string().min(1)),
});

// PLATFORM ADMIN (allowlist de e-mails com acesso à área /admin)
const adminEnvSchema = z.object({
  PLATFORM_ADMIN_EMAILS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter((email) => email.length > 0),
    ),
});

// TRANSACTIONAL EMAIL (Resend)
const emailEnvSchema = z.object({
  RESEND_API_KEY: optionalEnv(z.string().min(1)),
  RESEND_FROM_EMAIL: optionalEnv(z.string().min(3)),
  APP_URL: optionalEnv(z.url()),
});

// PUSH NOTIFICATIONS (Firebase Cloud Messaging HTTP v1, service account)
const pushEnvSchema = z.object({
  FCM_PROJECT_ID: optionalEnv(z.string().min(1)),
  FCM_CLIENT_EMAIL: optionalEnv(z.email()),
  FCM_PRIVATE_KEY: optionalEnv(z.string().min(1)),
});

// LOGGING
const loggingEnvSchema = z.object({
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

const aiEnvSchema = z.object({
  AI_PROVIDER: optionalEnv(z.string().min(1)),
  AI_MODEL: optionalEnv(z.string().min(1)),
  AI_API_KEY: optionalEnv(z.string().min(1)),
  AI_BASE_URL: optionalEnv(z.url()),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).default(2),
  TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
  TRANSCRIPTION_MAX_BYTES: z.coerce.number().int().positive().default(26_214_400),
  TRANSCRIPTION_MAX_DURATION_SECONDS: z.coerce.number().int().positive().default(600),
  TRANSCRIPTION_CONCURRENCY: z.coerce.number().int().positive().default(2),
  TRANSCRIPTION_TENANT_CONCURRENCY: z.coerce.number().int().positive().default(1),
  TRANSCRIPTION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  TRANSCRIPTION_RETRY_DELAY_MS: z.coerce.number().int().min(0).default(1000),
  TRANSCRIPTION_CONVERSION_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  TRANSCRIPTION_LANGUAGE: optionalEnv(z.string().min(2).max(10)),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
});

const integrationEnvSchema = z.object({
  CREDENTIALS_ENCRYPTION_KEY: optionalEnv(z.string().min(32)),
  QUEUE_DRIVER: z.enum(['bullmq', 'inline']).default('bullmq'),
  RATE_LIMIT_ENABLED: optionalBoolean,
  EVOLUTION_API_BASE_URL: optionalEnv(z.url()),
  EVOLUTION_API_KEY: optionalEnv(z.string().min(1)),
  EVOLUTION_WEBHOOK_SECRET: optionalEnv(z.string().min(1)),
  EVOLUTION_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  PUBLIC_API_URL: optionalEnv(z.url()),
  WHATSAPP_HISTORY_IMPORT_ENABLED: optionalBoolean.default(false),
  WHATSAPP_HISTORY_IMPORT_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  WHATSAPP_INSTANCE_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(5_000).default(60_000),
  WHATSAPP_DISCONNECT_CONFIRM_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(10_000),
  WHATSAPP_CONNECTION_CONFIRM_READS: z.coerce.number().int().min(2).max(10).default(3),
  WHATSAPP_CONNECTION_CONFIRM_INTERVAL_MS: z.coerce.number().int().min(0).default(500),
  WHATSAPP_CONNECT_FLOW_GRACE_MS: z.coerce.number().int().min(0).default(20_000),
  WHATSAPP_CONNECTION_FLAP_WINDOW_MS: z.coerce.number().int().min(0).max(300_000).default(30_000),
  WHATSAPP_PROVIDER_SETTLE_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
  WHATSAPP_CONNECTING_STALL_MS: z.coerce.number().int().min(60_000).default(120_000),
  WHATSAPP_QR_CACHE_TTL_MS: z.coerce.number().int().min(1_000).default(60_000),
  WHATSAPP_AUTO_RECREATE_STALE_SESSION: optionalBoolean.default(false),
  WHATSAPP_AUTO_RESTORE_ENABLED: optionalBoolean.default(true),
  WHATSAPP_AUTO_RESTORE_MIN_CLOSED_MS: z.coerce.number().int().min(10_000).default(30_000),
  WHATSAPP_AUTO_RESTORE_WAIT_MS: z.coerce.number().int().min(2_000).max(60_000).default(15_000),
  WEBHOOK_DEBUG: optionalBoolean,
  WEBHOOK_DEBUG_PAYLOAD: optionalBoolean,
  STORAGE_PROVIDER: z.enum(['local', 'minio', 's3']).default('local'),
  STORAGE_LOCAL_DIR: optionalEnv(z.string().min(1)),
  STORAGE_ENDPOINT: optionalEnv(z.string().min(1)),
  STORAGE_BUCKET: optionalEnv(z.string().min(1)),
  STORAGE_ACCESS_KEY: optionalEnv(z.string().min(1)),
  STORAGE_SECRET_KEY: optionalEnv(z.string().min(1)),
  STORAGE_REGION: optionalEnv(z.string().min(1)),
  MEDIA_MAX_BYTES: z.coerce.number().int().positive().default(26_214_400),
  LINK_PREVIEW_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  LINK_PREVIEW_MAX_BYTES: z.coerce.number().int().positive().default(524_288),
  LINK_PREVIEW_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(604_800),
  LINK_PREVIEW_FAILURE_TTL_SECONDS: z.coerce.number().int().positive().default(21_600),
  MEDIA_IMAGE_MAX_DIMENSION: z.coerce.number().int().positive().default(1600),
  MEDIA_IMAGE_QUALITY: z.coerce.number().int().min(1).max(100).default(80),
  MEDIA_THUMBNAIL_DIMENSION: z.coerce.number().int().positive().default(256),
  AVATAR_MAX_BYTES: z.coerce.number().int().positive().default(5_242_880),
  AVATAR_DIMENSION: z.coerce.number().int().positive().default(512),
  BILLING_TIMEZONE: z.string().min(1).default('America/Sao_Paulo'),
  BULK_MEDIA_MAX_RECIPIENTS: z.coerce.number().int().positive().default(100),
  BULK_MEDIA_INTERVAL_MS: z.coerce.number().int().min(0).default(1500),
  SCHEDULED_MESSAGE_SCAN_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  SCHEDULED_MESSAGE_INTERVAL_MS: z.coerce.number().int().min(0).default(1500),
  SCHEDULED_MESSAGE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  SCHEDULED_MESSAGE_MAX_RECIPIENTS: z.coerce.number().int().positive().default(100),
  SCHEDULED_MESSAGE_TIMEZONE: z.string().min(1).default('America/Sao_Paulo'),
  LEGAL_TERMS_VERSION: optionalEnv(z.string().min(1)),
  LEGAL_DPA_VERSION: optionalEnv(z.string().min(1)),
  ORDERUP_DPO_NAME: optionalEnv(z.string().min(1)),
  ORDERUP_DPO_EMAIL: optionalEnv(z.email()),
});

export const envSchema = appEnvSchema
  .merge(databaseEnvSchema)
  .merge(redisEnvSchema)
  .merge(authEnvSchema)
  .merge(emailEnvSchema)
  .merge(pushEnvSchema)
  .merge(adminEnvSchema)
  .merge(loggingEnvSchema)
  .merge(aiEnvSchema)
  .merge(integrationEnvSchema)
  .superRefine((env, ctx) => {
    if (env.AI_PROVIDER && (!env.AI_MODEL || !env.AI_API_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_PROVIDER'],
        message: 'AI_MODEL and AI_API_KEY are required when AI_PROVIDER is set',
      });
    }

    if (env.AUTH_COOKIE_SAMESITE === 'none' && env.AUTH_COOKIE_SECURE !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_COOKIE_SAMESITE'],
        message: 'AUTH_COOKIE_SECURE must be true when AUTH_COOKIE_SAMESITE is "none"',
      });
    }

    const fcmKeys = ['FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY'] as const;
    const missingFcm = fcmKeys.filter((key) => !env[key]);
    if (missingFcm.length > 0 && missingFcm.length < fcmKeys.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['FCM_PROJECT_ID'],
        message: `Missing push configuration: ${missingFcm.join(', ')}`,
      });
    }

    if (env.EVOLUTION_API_BASE_URL && !env.EVOLUTION_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['EVOLUTION_API_KEY'],
        message: 'EVOLUTION_API_KEY is required when EVOLUTION_API_BASE_URL is set',
      });
    }

    if (env.EVOLUTION_API_BASE_URL && !env.EVOLUTION_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['EVOLUTION_WEBHOOK_SECRET'],
        message:
          'EVOLUTION_WEBHOOK_SECRET is required when EVOLUTION_API_BASE_URL is set (public webhook)',
      });
    }

    if (env.STORAGE_PROVIDER === 'minio' || env.STORAGE_PROVIDER === 's3') {
      const missing = (
        ['STORAGE_ENDPOINT', 'STORAGE_BUCKET', 'STORAGE_ACCESS_KEY', 'STORAGE_SECRET_KEY'] as const
      ).filter((key) => !env[key]);
      if (missing.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['STORAGE_PROVIDER'],
          message: `Missing storage configuration: ${missing.join(', ')}`,
        });
      }
    }

    if (env.NODE_ENV === 'production') {
      if (env.CORS_ORIGINS.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: 'CORS_ORIGINS must be set in production',
        });
      }

      if (env.CORS_ORIGINS.includes('*')) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: 'CORS_ORIGINS must not contain "*" in production',
        });
      }

      if (env.EVOLUTION_API_BASE_URL && !env.CREDENTIALS_ENCRYPTION_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['CREDENTIALS_ENCRYPTION_KEY'],
          message: 'CREDENTIALS_ENCRYPTION_KEY is required in production when WhatsApp is enabled',
        });
      }

      if (env.EVOLUTION_API_BASE_URL && !env.PUBLIC_API_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['PUBLIC_API_URL'],
          message: 'PUBLIC_API_URL is required in production when WhatsApp is enabled',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): Env {
  const result = envSchema.safeParse(config);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return result.data;
}
