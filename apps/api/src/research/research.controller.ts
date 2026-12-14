import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFiles,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GenerateResearchReportDto } from './dto/search-research.dto';
import { ResearchService } from './research.service';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthUserContext } from '../common/types/auth-user.context';
import { memoryStorage } from 'multer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

class CarryResearchSourcesDto {
  @IsString() @MaxLength(100) previousRunId!: string;
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) sourceIds!: string[];
}

class AttachUploadedSourcesDto {
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) sourceIds!: string[];
}

class AddSupplementalLinkDto {
  @IsString() @MinLength(1) @MaxLength(256) title!: string;
  @IsString() @MinLength(1) @MaxLength(2048) url!: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
}

@ApiTags('AI 数据智搜')
@Controller('research')
export class ResearchController {
  constructor(private readonly research: ResearchService) {}

  @Get('filters')
  @Public()
  @ApiOperation({ summary: '读取研究检索动态筛选项' })
  filters() {
    return this.research.getFilterCatalog();
  }

  @Get('status')
  @Public()
  @ApiOperation({ summary: '读取研究检索服务能力状态' })
  status() {
    return this.research.getStatus();
  }

  @Post('runs/:runId/sources/link')
  @ApiOperation({ summary: '为当前检索历史添加用户补充链接' })
  addSupplementalLink(
    @Param('runId') runId: string,
    @Body() body: AddSupplementalLinkDto,
    @CurrentUser() user: AuthUserContext,
  ) {
    return this.research.addSupplementalLink(runId, user.userId, body);
  }

  @Post('runs/:runId/sources/carry')
  @ApiOperation({ summary: '重新检索后将本人原任务来源保留到新任务' })
  carrySources(
    @Param('runId') runId: string,
    @Body() body: CarryResearchSourcesDto,
    @CurrentUser() user: AuthUserContext,
  ) {
    return this.research.carryResearchSources(
      runId,
      body.previousRunId,
      user.userId,
      body.sourceIds,
    );
  }

  @Post('runs/:runId/sources/attach-uploads')
  @ApiOperation({ summary: '将本人上传文件关联到当前检索任务' })
  attachUploads(
    @Param('runId') runId: string,
    @Body() body: AttachUploadedSourcesDto,
    @CurrentUser() user: AuthUserContext,
  ) {
    return this.research.attachUploadedSources(
      runId,
      user.userId,
      body.sourceIds,
    );
  }

  @Post('runs/:runId/sources/upload')
  @ApiOperation({ summary: '为当前检索历史批量上传补充 Excel/CSV 数据' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string', format: 'binary' } },
      },
      required: ['files'],
    },
  })
  @UseInterceptors(
    FilesInterceptor('files', 10, {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024, files: 10 },
    }),
  )
  uploadSupplementalFiles(
    @Param('runId') runId: string,
    @UploadedFiles() files: Express.Multer.File[] = [],
    @CurrentUser() user: AuthUserContext,
  ) {
    return this.research.uploadSupplementalFiles(runId, user.userId, files);
  }

  @Post('upload')
  @ApiOperation({
    summary: '上传研究文档并写入用户补充数据知识库（私有免审，自动学习）',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    }),
  )
  upload(
    @UploadedFile() file?: Express.Multer.File,
    @CurrentUser() user?: AuthUserContext,
  ) {
    if (!file) throw new BadRequestException('请选择要上传的文件。');
    return this.research.upload(file, user?.userId ?? null);
  }

  @Post('report')
  @ApiOperation({ summary: '基于选定来源生成研究报告' })
  generateReport(
    @Body() body: GenerateResearchReportDto,
    @CurrentUser() user: AuthUserContext,
  ) {
    return this.research.generateReport(
      body.query,
      body.sourceIds,
      user.userId,
    );
  }
}
