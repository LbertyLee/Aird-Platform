import { Module } from '@nestjs/common';
import { DocumentParserService } from './document-parser.service';
import { PdfTextExtractor } from './pdf-text.extractor';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { ChinaYearbookDataService } from './china-yearbook-data.service';

/**
 * PDF / Office 文档解析（接入学习与研究工作台共用）。
 */
@Module({
  providers: [PdfTextExtractor, DocumentParserService, SiteDataDiscoveryService, ChinaYearbookDataService],
  exports: [PdfTextExtractor, DocumentParserService, SiteDataDiscoveryService, ChinaYearbookDataService],
})
export class DocumentParseModule {}
