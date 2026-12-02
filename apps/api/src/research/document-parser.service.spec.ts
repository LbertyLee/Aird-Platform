import { DocumentParserService } from './document-parser.service';
import type { PdfTextExtractor } from './pdf-text.extractor';
import { validateDatasetFile } from '../modules/dataset/dataset-file-preview';

describe('DocumentParserService upload formats', () => {
  it('extracts readable text from HTML instead of indexing markup', async () => {
    const parser = new DocumentParserService({} as PdfTextExtractor);
    const result = await parser.parseBuffer(
      'report.html',
      'text/html',
      Buffer.from(
        '<html><body><h1>Annual data</h1><script>ignore()</script><p>GDP grew 3%.</p></body></html>',
      ),
    );
    expect(result.storageType).toBe('knowledge');
    expect(result.textContent).toContain('Annual data');
    expect(result.textContent).toContain('GDP grew 3%.');
    expect(result.textContent).not.toContain('<p>');
    expect(result.textContent).not.toContain('ignore()');
  });

  it('accepts the requested ten file extensions in the knowledge upload validator', () => {
    const extensions = [
      'pdf',
      'csv',
      'xls',
      'xlsx',
      'doc',
      'docx',
      'txt',
      'md',
      'html',
      'json',
    ];
    for (const extension of extensions) {
      let buffer = Buffer.from('sample');
      if (extension === 'pdf') buffer = Buffer.from('%PDF-1.7');
      if (extension === 'doc' || extension === 'xls')
        buffer = Buffer.from('d0cf11e0a1b11ae1', 'hex');
      if (extension === 'docx' || extension === 'xlsx')
        buffer = Buffer.from('PK\u0003\u0004sample');
      expect(() =>
        validateDatasetFile({
          originalname: `sample.${extension}`,
          buffer,
          size: buffer.length,
        } as Express.Multer.File),
      ).not.toThrow();
    }
  });
});
