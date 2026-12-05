import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import {
  CurrentUserId,
  CurrentVerificationAge,
} from "../../auth/current-user.decorator.js";
import { reverified } from "../../auth/reverified.js";
import { KeyBackupService } from "../application/key-backup.service.js";
import {
  KeyCareService,
  NO_KEY_CARE,
} from "../application/key-care.service.js";
import { KeysService } from "../application/keys.service.js";
import { toPublicKeys } from "../application/public-keys.js";
import { InvalidInputError } from "@lib/kernel";
import { type KeySubmission, type RegisteredKeys } from "../domain/keys.js";
import { fromBase64 } from "./base64.js";
import {
  AddPqKeyDto,
  KeyBackupBoxDto,
  KeyProofDto,
  MyKeysDto,
  OpenKeyBackupDto,
  PublicKeysDto,
  PutKeyBackupDto,
  RegisterKeysDto,
  UpdateKeyCareDto,
} from "./dto/keys.dto.js";

const toSubmission = (body: RegisterKeysDto): KeySubmission => {
  if (
    (body.pq_signing_public_key === undefined) !==
    (body.pq_signature === undefined)
  ) {
    throw new InvalidInputError(
      "pq_signing_public_key and pq_signature go together",
    );
  }
  return {
    keyVersion: body.key_version,
    kemPublicKey: fromBase64(body.kem_public_key),
    signingPublicKey: fromBase64(body.signing_public_key),
    signature: fromBase64(body.signature),
    ...(body.pq_signing_public_key !== undefined &&
    body.pq_signature !== undefined
      ? {
          pq: {
            signingPublicKey: fromBase64(body.pq_signing_public_key),
            signature: fromBase64(body.pq_signature),
          },
        }
      : {}),
  };
};

const optionalBytes = (base64: string | undefined) =>
  base64 === undefined ? undefined : fromBase64(base64);

const toDto = (keys: RegisteredKeys): PublicKeysDto => toPublicKeys(keys);

/** Made from what was just written: a failed read must not make accepted keys look refused to the app. */
const newKeysDto = (keys: RegisteredKeys): MyKeysDto => ({
  ...toDto(keys),
  ...NO_KEY_CARE,
});

// Public end-to-end keys. Private keys never reach the server (docs/crypto-protocol.md in the app).
@ApiTags("keys")
@ApiBearerAuth()
@Controller()
export class KeysController {
  constructor(
    private readonly keys: KeysService,
    private readonly care: KeyCareService,
    private readonly backups: KeyBackupService,
  ) {}

  private async myKeys(me: string): Promise<MyKeysDto> {
    const [keys, care] = await Promise.all([
      this.keys.mine(me),
      this.care.mine(me),
    ]);
    return { ...toDto(keys), ...care };
  }

  @Get("users/me/keys")
  @ApiOperation({ summary: "The caller's registered public keys" })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  mine(@CurrentUserId() me: string): Promise<MyKeysDto> {
    return this.myKeys(me);
  }

  @Post("users/me/keys")
  @ApiOperation({
    summary: "Register the caller's first public keys (signed by the caller)",
  })
  @ApiResponse({ status: 201, type: MyKeysDto })
  @ApiResponse({
    status: 400,
    description: "Malformed keys or a signature that does not verify",
  })
  @ApiResponse({ status: 409, description: "Keys are already registered" })
  async register(
    @CurrentUserId() me: string,
    @Body() body: RegisterKeysDto,
  ): Promise<MyKeysDto> {
    return newKeysDto(await this.keys.register(me, toSubmission(body)));
  }

  @Put("users/me/keys/pq")
  @ApiOperation({
    summary:
      "Give the caller's registered keys their post-quantum signing key (ML-DSA-65), signed by them and by itself. Sent again, the same key is accepted; a key version never takes another one.",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({
    status: 400,
    description: "A malformed key, or signatures that do not verify",
  })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  @ApiResponse({
    status: 409,
    description:
      "The keys changed meanwhile, or already have another post-quantum key",
  })
  async addPq(
    @CurrentUserId() me: string,
    @Body() body: AddPqKeyDto,
  ): Promise<MyKeysDto> {
    await this.keys.addPq(me, body.key_version, {
      signingPublicKey: fromBase64(body.pq_signing_public_key),
      signature: fromBase64(body.pq_signature),
    });
    return this.myKeys(me);
  }

  @Post("users/me/keys/proof")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "The phone proves it still holds the registered keys (a signature of the day)",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({
    status: 400,
    description: "A day that is not today, or a signature that does not verify",
  })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  @ApiResponse({ status: 409, description: "The keys changed meanwhile" })
  async prove(
    @CurrentUserId() me: string,
    @Body() body: KeyProofDto,
  ): Promise<MyKeysDto> {
    await this.care.prove(me, {
      keyVersion: body.key_version,
      day: body.day,
      signature: fromBase64(body.signature),
      pqSignature: optionalBytes(body.pq_signature),
    });
    return this.myKeys(me);
  }

  @Patch("users/me/keys/care")
  @ApiOperation({
    summary:
      "The user just proved they kept their recovery phrase, or says where they keep it",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({ status: 400, description: "Nothing to change" })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  @ApiResponse({ status: 409, description: "The keys changed meanwhile" })
  async updateCare(
    @CurrentUserId() me: string,
    @Body() body: UpdateKeyCareDto,
  ): Promise<MyKeysDto> {
    await this.care.updatePhrase(me, {
      keyVersion: body.key_version,
      checked: body.phrase_checked,
      location: body.phrase_location,
    });
    return this.myKeys(me);
  }

  @Put("users/me/keys/backup")
  @ApiOperation({
    summary:
      "Back the keys up in a passkey: a box of the seed the server cannot open, signed by the keys in it. Replaces the caller's last backup.",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({
    status: 400,
    description:
      "A malformed backup, a made_at too far from now, or a signature that does not verify",
  })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  @ApiResponse({
    status: 409,
    description:
      "The keys changed meanwhile, or a backup made later is already there",
  })
  async putBackup(
    @CurrentUserId() me: string,
    @Body() body: PutKeyBackupDto,
  ): Promise<MyKeysDto> {
    await this.backups.put(me, {
      keyVersion: body.key_version,
      credentialId: body.credential_id,
      synced: body.synced,
      madeAt: body.made_at,
      box: fromBase64(body.box),
      signature: fromBase64(body.signature),
      pqSignature: optionalBytes(body.pq_signature),
    });
    return this.myKeys(me);
  }

  @Post("users/me/keys/backup/open")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "The box of the passkey backup, for a phone that just used that passkey. Needs a Clerk reverification less than 10 minutes old; the user is alerted (critical push).",
  })
  @ApiResponse({ status: 200, type: KeyBackupBoxDto })
  @ApiResponse({ status: 400, description: "Not a credential id" })
  @ApiResponse({
    status: 403,
    description:
      "Reverification needed: the body is Clerk's reverification hint (clerk_error), handled by useReverification",
  })
  @ApiResponse({ status: 404, description: "No backup of the account's keys" })
  @ApiResponse({
    status: 409,
    description: "This passkey does not hold the backup",
  })
  openBackup(
    @CurrentUserId() me: string,
    @CurrentVerificationAge() fva: [number, number] | null,
    @Body() body: OpenKeyBackupDto,
  ): Promise<KeyBackupBoxDto> {
    return reverified(() => this.backups.open(me, body.credential_id, fva));
  }

  @Delete("users/me/keys/backup")
  @ApiOperation({
    summary:
      "Delete the caller's passkey backup. Needs a Clerk reverification less than 10 minutes old.",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({
    status: 403,
    description:
      "Reverification needed: the body is Clerk's reverification hint (clerk_error), handled by useReverification",
  })
  @ApiResponse({ status: 404, description: "No backup" })
  async removeBackup(
    @CurrentUserId() me: string,
    @CurrentVerificationAge() fva: [number, number] | null,
  ): Promise<MyKeysDto> {
    await reverified(() => this.backups.remove(me, fva));
    return this.myKeys(me);
  }

  @Post("users/me/keys/reset")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Replace the caller's lost or compromised keys (signed by the new keys, next key_version). Needs a Clerk reverification less than 10 minutes old; others may use the new keys after a quarantine (72 h).",
  })
  @ApiResponse({ status: 200, type: MyKeysDto })
  @ApiResponse({
    status: 400,
    description:
      "Malformed keys, a signature that does not verify, or the current keys again",
  })
  @ApiResponse({
    status: 403,
    description:
      "Reverification needed: the body is Clerk's reverification hint (clerk_error), handled by useReverification",
  })
  @ApiResponse({ status: 404, description: "No keys registered yet" })
  @ApiResponse({
    status: 409,
    description:
      "key_version is not the next one, or the keys changed meanwhile",
  })
  async reset(
    @CurrentUserId() me: string,
    @CurrentVerificationAge() fva: [number, number] | null,
    @Body() body: RegisterKeysDto,
  ): Promise<MyKeysDto> {
    return reverified(async () =>
      newKeysDto(await this.keys.reset(me, toSubmission(body), fva)),
    );
  }

  @Get("keys")
  @ApiOperation({
    summary:
      "Public keys of some users: the caller, people they trust and people who trust them. Users without keys are left out.",
  })
  @ApiQuery({
    name: "user_ids",
    description: "Comma-separated Clerk ids (50 at most)",
    required: true,
  })
  @ApiResponse({ status: 200, type: [PublicKeysDto] })
  async visible(
    @CurrentUserId() me: string,
    @Query("user_ids") userIds: string,
  ): Promise<PublicKeysDto[]> {
    const ids = (userIds ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    return (await this.keys.visible(me, ids)).map(toDto);
  }
}
