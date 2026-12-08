import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  StreamableFile,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { FILE_PART_BYTES } from "@lib/contracts";
import { BINARY_TYPE, BinaryBody } from "@lib/platform";
import { CurrentUserId } from "../../auth/current-user.decorator.js";
import { ContractsFacade } from "../application/contracts.facade.js";
import { ReservedFileDTO } from "./dto/contract.dto.js";
import { ReserveFilesDTO } from "./dto/contract-inputs.dto.js";

// The encrypted files of a "memories" envelope, sent and read part by part (the app's docs/crypto-protocol.md,
// "Files"). Their names, types and keys are inside the sealed envelope: nothing here opens them.
@ApiTags("contracts")
@ApiBearerAuth()
@ApiResponse({
  status: 503,
  description: "The handover service or the file storage is unavailable",
})
@Controller("contracts/:id/files")
export class ContractFilesController {
  constructor(private readonly contracts: ContractsFacade) {}

  @Post()
  @ApiOperation({
    summary:
      "Reserve the files the next sealing adds (owner of a memories contract they may seal). Files reserved before and never sealed are given up.",
  })
  @ApiResponse({
    status: 201,
    type: [ReservedFileDTO],
    description: "In the order of the sizes sent",
  })
  @ApiResponse({
    status: 400,
    description: "Too many files, too big, or not a memories contract",
  })
  @ApiResponse({ status: 404, description: "Contract not found" })
  @ApiResponse({ status: 409, description: "Not possible in this status" })
  @ApiResponse({
    status: 422,
    description: "No room left, for the account or in all",
  })
  reserve(
    @CurrentUserId() me: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() { sizes }: ReserveFilesDTO,
  ): Promise<ReservedFileDTO[]> {
    return this.contracts.reserveFiles(me, id, sizes);
  }

  @Put(":fileId/parts/:part")
  @HttpCode(204)
  @ApiOperation({
    summary:
      "Send one encrypted part of a reserved file: 4 MiB (4194304 bytes), the last part the rest. Sent again, it replaces itself.",
  })
  @ApiConsumes(BINARY_TYPE)
  @ApiBody({ schema: { type: "string", format: "binary" } })
  @ApiResponse({ status: 204, description: "Kept" })
  @ApiResponse({ status: 400, description: "Not the part's exact length" })
  @ApiResponse({ status: 404, description: "Contract or file not found" })
  @ApiResponse({
    status: 409,
    description: "The file is sealed, or was given up",
  })
  @ApiResponse({ status: 413, description: "Longer than a part" })
  async putPart(
    @CurrentUserId() me: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("fileId", ParseUUIDPipe) fileId: string,
    @Param("part", ParseIntPipe) part: number,
    @BinaryBody(FILE_PART_BYTES) bytes: Uint8Array,
  ): Promise<void> {
    await this.contracts.putFilePart(me, id, fileId, part, bytes);
  }

  @Get(":fileId/parts/:part")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary:
      "One encrypted part of a sealed file: for the owner, and for the accessor once released",
  })
  @ApiResponse({
    status: 200,
    content: {
      [BINARY_TYPE]: { schema: { type: "string", format: "binary" } },
    },
  })
  @ApiResponse({
    status: 404,
    description: "Contract or file not found, or not the caller's to read",
  })
  async part(
    @CurrentUserId() me: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("fileId", ParseUUIDPipe) fileId: string,
    @Param("part", ParseIntPipe) part: number,
  ): Promise<StreamableFile> {
    return new StreamableFile(
      await this.contracts.filePart(me, id, fileId, part),
    );
  }
}
