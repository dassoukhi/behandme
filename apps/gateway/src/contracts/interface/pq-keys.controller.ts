import { Body, Controller, Put } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { CurrentUserId } from "../../auth/current-user.decorator.js";
import { KeyCareService } from "../../keys/application/key-care.service.js";
import { toPublicKeys } from "../../keys/application/public-keys.js";
import { AddPqKeyDto, MyKeysDto } from "../../keys/interface/dto/keys.dto.js";
import { ContractsFacade } from "../application/contracts.facade.js";

// Here rather than with the other key routes: adding the post-quantum key waits until every envelope the caller
// sealed with these keys is countersigned, which the contracts facade can see.
@ApiTags("keys")
@ApiBearerAuth()
@Controller()
export class PqKeysController {
  constructor(
    private readonly contracts: ContractsFacade,
    private readonly care: KeyCareService,
  ) {}

  @Put("users/me/keys/pq")
  @ApiOperation({
    summary:
      "Give the caller's registered keys their post-quantum signing key (ML-DSA-65), signed by them and by itself, once every envelope they sealed with these keys carries its ML-DSA-65 signature (PUT /contracts/{id}/manifest-signature, with this pending key). Sent again, the same key is accepted; a key version never takes another one.",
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
      "Envelopes sealed with these keys are not countersigned yet, the keys changed meanwhile, or they already have another post-quantum key",
  })
  async addPq(
    @CurrentUserId() me: string,
    @Body() body: AddPqKeyDto,
  ): Promise<MyKeysDto> {
    const keys = await this.contracts.addPqKey(me, body.key_version, {
      pq_signing_public_key: body.pq_signing_public_key,
      pq_key_signature: body.pq_signature,
    });
    return { ...toPublicKeys(keys), ...(await this.care.mine(me)) };
  }
}
