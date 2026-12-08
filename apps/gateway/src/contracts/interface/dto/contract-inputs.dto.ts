import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBase64,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import {
  CLAIM_REASONS,
  type ClaimReason,
  CONTRACT_CATEGORIES,
  type ContractCategory,
} from "@lib/contracts";

// The owner is the authenticated caller. Status and every life-cycle field are changed by handover
// only, never accepted from the client.
export class CreateContractDTO {
  @ApiProperty({ enum: CONTRACT_CATEGORIES, example: "networks" })
  @IsIn(CONTRACT_CATEGORIES)
  category: ContractCategory;

  @ApiPropertyOptional({
    description:
      "Short description visible to every participant: never put anything secret here",
    maxLength: 280,
    nullable: true,
    type: String,
    example: "Accès à mes réseaux sociaux",
  })
  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string | null;

  @ApiProperty({
    description: "Clerk ID of the accessor (must be someone the caller trusts)",
    example: "user_2qrstuvwxyz123456",
  })
  @IsString()
  @IsNotEmpty()
  accessor_id: string;

  @ApiProperty({
    description:
      "Clerk IDs of 1 to 3 distinct validators (people the caller trusts), in order; exactly 3 for finances",
    type: [String],
    minItems: 1,
    maxItems: 3,
    example: ["user_2aaaaaaaaaaaaaaa", "user_2bbbbbbbbbbbbbbb"],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  validator_ids: string[];

  @ApiPropertyOptional({
    description:
      "Days the owner has to cancel a claim before a release (3 to 90, 15 by default; at least 15 for finances)",
    minimum: 3,
    maximum: 90,
    example: 15,
  })
  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(90)
  contest_days?: number;

  @ApiPropertyOptional({
    description:
      "The owner's explicit consent to a claim saying they can no longer act (their health: GDPR art. 9). False by default; without it, only a death can be given as the reason. Never for finances.",
  })
  @IsOptional()
  @IsBoolean()
  incapacity_allowed?: boolean;
}

// Descriptive fields and the contest window; participants change by re-sealing.
export class UpdateContractDTO {
  @ApiPropertyOptional({ enum: CONTRACT_CATEGORIES })
  @IsOptional()
  @IsIn(CONTRACT_CATEGORIES)
  category?: ContractCategory;

  @ApiPropertyOptional({ maxLength: 280, nullable: true, type: String })
  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string | null;

  @ApiPropertyOptional({
    description:
      "Days the owner has to cancel a claim before a release (3 to 90, 15 by default; at least 15 for finances)",
    minimum: 3,
    maximum: 90,
    example: 15,
  })
  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(90)
  contest_days?: number;

  @ApiPropertyOptional({
    description:
      "The owner's explicit consent to a claim saying they can no longer act (their health: GDPR art. 9). False by default; without it, only a death can be given as the reason. Never for finances.",
  })
  @IsOptional()
  @IsBoolean()
  incapacity_allowed?: boolean;
}

class ShareWrapDTO {
  @ApiProperty({ example: "user_2aaaaaaaaaaaaaaa" })
  @IsString()
  @IsNotEmpty()
  user_id: string;

  @ApiProperty({ description: "1 to n, the validator's position", example: 1 })
  @IsInt()
  @Min(1)
  @Max(3)
  index: number;

  @ApiProperty({ example: 1 })
  @IsInt()
  @Min(1)
  key_version: number;

  @ApiProperty({
    description: "The share wrapped to that validator (HPKE X-Wing), base64",
  })
  @IsBase64()
  @MaxLength(2000)
  wrap: string;
}

/**
 * What the owner's phone sealed (docs/crypto-protocol.md in the app, "Sealing"). The server checks it
 * against the participants and their registered keys; it can never open it.
 */
export class SealContractDTO {
  @ApiProperty({
    description: "The contract version the owner saw",
    example: 1,
  })
  @IsInt()
  @Min(1)
  expected_version: number;

  @ApiProperty({ description: "Must be someone the caller trusts, with keys" })
  @IsString()
  @IsNotEmpty()
  accessor_id: string;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 3 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  validator_ids: string[];

  @ApiProperty({ description: "The encrypted secret, base64" })
  @IsBase64()
  @MaxLength(90000)
  envelope: string;

  @ApiProperty({ description: "The contract key wrapped to the owner, base64" })
  @IsBase64()
  @MaxLength(2000)
  owner_wrap: string;

  @ApiProperty({ type: () => [ShareWrapDTO] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => ShareWrapDTO)
  shares: ShareWrapDTO[];

  @ApiProperty({
    description: "The manifest the owner signed (behyndme/v1/manifest)",
    type: "object",
    additionalProperties: true,
  })
  @IsObject()
  manifest: Record<string, unknown>;

  @ApiProperty({
    description:
      "Ed25519 by the owner over the RFC 8785 JSON of the manifest, base64",
  })
  @IsBase64()
  @MaxLength(100)
  manifest_signature: string;

  @ApiPropertyOptional({
    description:
      "ML-DSA-65 by the owner over the same, base64 (3309 bytes): required once the owner's keys have their post-quantum key, or with pq_signing_public_key",
  })
  @IsOptional()
  @IsBase64()
  @MaxLength(4500)
  manifest_pq_signature?: string;

  @ApiPropertyOptional({
    description:
      "Before the owner's keys have their post-quantum key: the one they are about to add (ML-DSA-65, base64), with which manifest_pq_signature is checked and kept. Ignored once the key is registered",
  })
  @IsOptional()
  @IsBase64()
  @MaxLength(2700)
  pq_signing_public_key?: string;

  @ApiPropertyOptional({
    description:
      "With pq_signing_public_key: Ed25519 by the current signing key, then ML-DSA-65 by that key, over the RFC 8785 JSON of {type: 'behyndme/v2/key-registration', user_id, key_version, kem_public_key, signing_public_key, pq_signing_public_key} (3373 bytes, base64)",
  })
  @IsOptional()
  @IsBase64()
  @MaxLength(4600)
  pq_key_signature?: string;

  @ApiPropertyOptional({
    description:
      "Every file the envelope now holds (memories only): reserved and sent in full, or sealed with it already. Its others are erased: left out, all of them",
    type: [String],
    format: "uuid",
    maxItems: 10,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  file_ids?: string[];
}

/** The files the next sealing adds to a memories contract. */
export class ReserveFilesDTO {
  @ApiProperty({
    description:
      "Encrypted bytes of each file, every part together: 25 MB a file, 100 MB an envelope",
    type: [Number],
    minItems: 1,
    maxItems: 10,
    example: [5242880],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsInt({ each: true })
  @Min(1, { each: true })
  sizes: number[];
}

/** The owner's ML-DSA-65 signature of the current sealing's manifest, for a sealing from before their post-quantum key. */
export class CountersignManifestDTO {
  @ApiProperty({ description: "The sealing it signs", example: 1 })
  @IsInt()
  @Min(1)
  sealed_version: number;

  @ApiProperty({
    description:
      "ML-DSA-65 by the owner's post-quantum key over the RFC 8785 JSON of the manifest, base64 (3309 bytes)",
  })
  @IsBase64()
  @MaxLength(4500)
  pq_signature: string;

  @ApiProperty({
    description:
      "The post-quantum key the caller is about to add (ML-DSA-65, base64), with which the signature is checked: a sealing is countersigned only before the key is registered",
  })
  @IsBase64()
  @MaxLength(2700)
  pq_signing_public_key: string;

  @ApiProperty({
    description:
      "Ed25519 by the current signing key, then ML-DSA-65 by pq_signing_public_key, over the RFC 8785 JSON of {type: 'behyndme/v2/key-registration', user_id, key_version, kem_public_key, signing_public_key, pq_signing_public_key} (3373 bytes, base64)",
  })
  @IsBase64()
  @MaxLength(4600)
  pq_key_signature: string;
}

/** Why the owner's envelope should be handed over now. */
export class FileClaimDTO {
  @ApiProperty({
    enum: CLAIM_REASONS,
    description:
      "death; incapacity (the owner can no longer act) only where they consented to it: the contract's claim_reasons",
  })
  @IsIn(CLAIM_REASONS)
  reason: ClaimReason;

  @ApiPropertyOptional({
    description:
      "Incapacity only, and required then: why the owner can no longer act, in 20 to 1,000 characters. Shown in the app to the contract's participants, never in e-mails or the log, and erased once the claim ends.",
    maxLength: 1000,
    example: "Hospitalisée depuis le 3 mars, dans le coma.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  statement?: string;
}

export class RevokeContractDTO {
  @ApiProperty({
    description: "The contract version the owner saw",
    example: 2,
  })
  @IsInt()
  @Min(1)
  expected_version: number;
}

/**
 * A validator's decision on the open claim. Approving is re-wrapping their share to the accessor on
 * their phone (the app's docs/crypto-protocol.md, "Reading and release").
 */
export class DecisionDTO {
  @ApiProperty({
    description: "true to approve the release, false to refuse it",
  })
  @IsBoolean()
  approve: boolean;

  @ApiPropertyOptional({
    description:
      "Approve only: the validator's share, wrapped to the accessor's current key for this claim (HPKE X-Wing), base64",
  })
  @IsOptional()
  @IsBase64()
  @MaxLength(2000)
  release_wrap?: string;

  @ApiPropertyOptional({
    description:
      "Approve only: the accessor key version the share was wrapped to",
    example: 1,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  accessor_key_version?: number;
}
