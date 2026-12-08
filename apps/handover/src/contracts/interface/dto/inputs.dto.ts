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
  IsISO8601,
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

export class NewContractDto {
  @IsIn(CONTRACT_CATEGORIES)
  category: ContractCategory;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string | null;

  @IsString()
  @IsNotEmpty()
  accessor_id: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  validator_ids: string[];

  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(90)
  contest_days?: number;

  @IsOptional()
  @IsBoolean()
  incapacity_allowed?: boolean;
}

export class ContractChangesDto {
  @IsOptional()
  @IsIn(CONTRACT_CATEGORIES)
  category?: ContractCategory;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string | null;

  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(90)
  contest_days?: number;

  @IsOptional()
  @IsBoolean()
  incapacity_allowed?: boolean;
}

export class FileClaimDto {
  @IsIn(CLAIM_REASONS)
  reason: ClaimReason;

  // The rules (required for an incapacity, 20 to 1,000 characters once trimmed) are the domain's.
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  statement?: string;
}

class ShareDto {
  @IsString()
  @IsNotEmpty()
  user_id: string;

  @IsInt()
  @Min(1)
  @Max(3)
  index: number;

  @IsInt()
  @Min(1)
  key_version: number;

  @IsBase64()
  @MaxLength(2000)
  wrap: string;
}

export class RegisteredKeyDto {
  @IsString()
  @IsNotEmpty()
  user_id: string;

  @IsInt()
  @Min(1)
  key_version: number;

  @IsString()
  fingerprint: string;

  @IsBase64()
  @MaxLength(100)
  signing_public_key: string;

  @IsOptional()
  @IsBase64()
  @MaxLength(2700)
  pq_signing_public_key: string | null;

  @IsISO8601()
  usable_from: string;
}

/** The sealed material (from the owner's phone) and the participants' current keys (from the gateway). */
export class SealDto {
  @IsInt()
  @Min(1)
  expected_version: number;

  @IsString()
  @IsNotEmpty()
  accessor_id: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  validator_ids: string[];

  @IsBase64()
  @MaxLength(90000)
  envelope: string;

  @IsBase64()
  @MaxLength(2000)
  owner_wrap: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => ShareDto)
  shares: ShareDto[];

  @IsObject()
  manifest: Record<string, unknown>;

  @IsBase64()
  @MaxLength(100)
  manifest_signature: string;

  @IsOptional()
  @IsBase64()
  @MaxLength(4500)
  manifest_pq_signature?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  file_ids?: string[];

  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => RegisteredKeyDto)
  registered_keys: RegisteredKeyDto[];
}

/** Their number and size are checked by domain/files.ts. */
export class ReserveFilesDto {
  @IsArray()
  @IsInt({ each: true })
  sizes: number[];
}

/** The owner's ML-DSA-65 signature of the current sealing's manifest, and their current keys (from the gateway). */
export class CountersignDto {
  @IsInt()
  @Min(1)
  sealed_version: number;

  @IsBase64()
  @MaxLength(4500)
  pq_signature: string;

  @ValidateNested()
  @Type(() => RegisteredKeyDto)
  owner_key: RegisteredKeyDto;
}

export class RevokeDto {
  @IsInt()
  @Min(1)
  expected_version: number;
}

/** A validator's decision, and the accessor's current keys (from the gateway) to check an approval. */
export class DecisionDto {
  @IsBoolean()
  approve: boolean;

  @IsOptional()
  @IsBase64()
  @MaxLength(2000)
  release_wrap?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  accessor_key_version?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => RegisteredKeyDto)
  accessor_key?: RegisteredKeyDto;
}
