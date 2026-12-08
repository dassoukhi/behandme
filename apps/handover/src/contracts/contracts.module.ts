import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ClaimsService } from "./application/claims.service.js";
import { ContractsService } from "./application/contracts.service.js";
import { FilesService } from "./application/files.service.js";
import { HandoverEvents } from "./application/handover-events.js";
import {
  CLOCK,
  CONTEST_OVERRIDE,
  FILE_QUOTAS,
  FILE_STORAGE,
  type FileQuotas,
  type FileStorage,
  HANDOVER_STORES,
  SEAL_CRYPTO,
  SHA256,
} from "./application/ports.js";
import { SealingService } from "./application/sealing.service.js";
import { systemClock } from "@lib/kernel";
import { contestOverrideMs } from "./domain/claims.js";
import { MIB } from "./domain/files.js";
import { nodeSealCrypto } from "./infrastructure/node-seal-crypto.js";
import { KyselyHandoverStores } from "./infrastructure/kysely-handover.stores.js";
import { S3FileStorage } from "./infrastructure/s3-file-storage.js";
import { nodeSha256 } from "./infrastructure/sha256.js";
import { ContractsController } from "./interface/internal.controller.js";
import { HandoverMessaging } from "./interface/handover-messaging.js";

@Module({
  controllers: [ContractsController],
  providers: [
    ContractsService,
    SealingService,
    ClaimsService,
    FilesService,
    HandoverEvents,
    HandoverMessaging,
    { provide: HANDOVER_STORES, useClass: KyselyHandoverStores },
    { provide: SHA256, useValue: nodeSha256 },
    { provide: SEAL_CRYPTO, useValue: nodeSealCrypto },
    { provide: CLOCK, useValue: systemClock },
    {
      provide: FILE_STORAGE,
      useFactory: (config: ConfigService): FileStorage | null => {
        const endpoint = config.get<string>("FILES_S3_ENDPOINT");
        if (!endpoint) return null;
        return new S3FileStorage({
          endpoint,
          region: config.getOrThrow<string>("FILES_S3_REGION"),
          bucket: config.getOrThrow<string>("FILES_S3_BUCKET"),
          accessKeyId: config.getOrThrow<string>("FILES_S3_ACCESS_KEY_ID"),
          secretAccessKey: config.getOrThrow<string>(
            "FILES_S3_SECRET_ACCESS_KEY",
          ),
        });
      },
      inject: [ConfigService],
    },
    {
      provide: FILE_QUOTAS,
      useFactory: (config: ConfigService): FileQuotas => ({
        accountBytes: config.getOrThrow<number>("FILES_ACCOUNT_MAX_MB") * MIB,
        totalBytes: config.getOrThrow<number>("FILES_TOTAL_MAX_MB") * MIB,
      }),
      inject: [ConfigService],
    },
    {
      provide: CONTEST_OVERRIDE,
      useFactory: (config: ConfigService) =>
        contestOverrideMs(
          config.get<string>("CLAIM_CONTEST_SECONDS_OVERRIDE"),
          config.get<string>("NODE_ENV"),
        ),
      inject: [ConfigService],
    },
  ],
})
export class ContractsModule {}
