import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import { ZipArchive } from 'archiver';
import { DataSource, Repository } from 'typeorm';
import { ChecklistService } from '../../checklist/services/checklist.service';
import { S3StorageService } from '../../common/s3/s3-storage.service';
import { Requirement } from '../../checklist/entities/requirement.entity';
import { MedicalFile } from '../entities/medical-file.entity';
import { MedicalResult } from '../entities/medical-result.entity';
import { InterpretationService } from './interpretation.service';
import { requirementMatchesFinding } from './checklist-finding-matcher';
import type { UploadedMedicalFile } from '../types/uploaded-medical-file.interface';
import type { ChecklistMatchedFinding, ExtractedFinding } from '../types/extracted-finding.interface';
import type { UpdateResultDateDto } from '../dto/update-result-date.dto';
import type { ConfirmResultDto } from '../dto/confirm-result.dto';
import {
  TelegramAttachmentTooLargeError,
  TelegramNotificationService,
} from '../../notifications/services/telegram-notification.service';

@Injectable()
export class RecordsService {
  private readonly logger = new Logger(RecordsService.name);
  constructor(
    @InjectRepository(MedicalFile) private readonly files: Repository<MedicalFile>,
    @InjectRepository(MedicalResult) private readonly results: Repository<MedicalResult>,
    @InjectRepository(Requirement) private readonly requirements: Repository<Requirement>,
    private readonly storage: S3StorageService,
    private readonly interpretation: InterpretationService,
    private readonly dataSource: DataSource,
    private readonly checklist: ChecklistService,
    @Optional() private readonly telegram?: TelegramNotificationService,
  ) {}
  async upload(file: UploadedMedicalFile, userId: number): Promise<{ file: MedicalFile; result: MedicalResult }> {
    if (!file || file.size > 20 * 1024 * 1024)
      throw new PayloadTooLargeException('File is required and must be at most 20 MB');
    const id = randomUUID();
    const key = `medical/${id}`;
    this.logger.log(
      JSON.stringify({
        event: 'medical_file_upload',
        fileRef: id.slice(0, 8),
        extension: file.originalname
          .split('.')
          .pop()
          ?.toLowerCase()
          .replace(/[^a-z0-9]/g, '')
          .slice(0, 8),
        contentType: file.mimetype,
        bytes: file.size,
      }),
    );
    await this.storage.uploadFile({ key, body: file.buffer, contentType: file.mimetype });
    try {
      const { record, result } = await this.dataSource.transaction(async (manager) => {
        const record = await manager.getRepository(MedicalFile).save(
          manager.getRepository(MedicalFile).create({
            id,
            uploadedBy: String(userId),
            objectKey: key,
            originalName: file.originalname
              .replace(/[\\/\r\n]/g, '_')
              .toLowerCase()
              .slice(0, 255),
            contentType: file.mimetype,
            byteSize: file.size,
          }),
        );
        const result = await manager.getRepository(MedicalResult).save(
          manager.getRepository(MedicalResult).create({
            fileId: id,
            versionNumber: 1,
            testName: null,
            resultDate: null,
            collectionDate: null,
            issueDate: null,
            legacyResultDate: null,
            legacyExtractedFindingDates: null,
            summary: null,
            normality: null,
            interpretationStatus: 'pending',
            modelVersion: null,
            promptVersion: null,
            schemaVersion: '1',
            supersededBy: null,
          }),
        );
        result.requirements = [];
        record.results = [result];
        return { record, result };
      });
      return { file: record, result };
    } catch (error) {
      await this.storage.deleteFile(key).catch(() => undefined);
      throw error;
    }
  }
  async list(): Promise<MedicalFile[]> {
    return this.files.find({ relations: { results: { requirements: true } }, order: { uploadedAt: 'DESC' } });
  }
  async file(id: string): Promise<MedicalFile> {
    const file = await this.files.findOneBy({ id });
    if (!file) throw new NotFoundException('File not found');
    return file;
  }
  async download(id: string): Promise<{ file: MedicalFile; bytes: Buffer }> {
    const file = await this.file(id);
    const bytes = await this.storage.downloadFile(file.objectKey);
    return { file, bytes };
  }
  async downloadStream(id: string): Promise<{ file: MedicalFile; stream: Readable }> {
    const file = await this.file(id);
    const stream = await this.storage.downloadFileStream(file.objectKey);
    return { file, stream };
  }
  async downloadUrl(file: MedicalFile): Promise<string> {
    return this.storage.createDownloadUrl(file.objectKey, file.originalName, file.contentType);
  }
  async sendToTelegram(id: string, userId: number): Promise<{ mode: 'document' | 'link' }> {
    const file = await this.files.findOne({ where: { id }, relations: { results: { requirements: true } } });
    if (!file) throw new NotFoundException('File not found');
    const chatId = String(userId);
    if (!this.telegram) throw new ServiceUnavailableException('Telegram notifications are not configured.');
    const telegramDocumentLimit = 50 * 1024 * 1024;
    const title = `Название: ${analysisTitle(file)}`;
    await this.telegram.sendMessage(chatId, title);

    if (file.byteSize <= telegramDocumentLimit) {
      try {
        const bytes = await this.storage.downloadFile(file.objectKey);
        await this.telegram.sendDocument(chatId, {
          bytes,
          fileName: file.originalName,
          contentType: file.contentType,
        });
        return { mode: 'document' };
      } catch (error) {
        if (!(error instanceof TelegramAttachmentTooLargeError)) throw error;
      }
    }

    const url = await this.downloadUrl(file);
    if (!/^https:\/\//i.test(url)) {
      throw new ServiceUnavailableException('A private HTTPS link for this file is not available.');
    }
    await this.telegram.sendMessage(chatId, `Ссылка на файл:\n${url}`);
    return { mode: 'link' };
  }
  async archive(): Promise<PassThrough> {
    const files = await this.files.find({ order: { uploadedAt: 'ASC' } });
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const stream = new PassThrough();
    archive.on('error', (error) => stream.destroy(error));
    archive.pipe(stream);
    void (async () => {
      try {
        for (const file of files)
          archive.append(await this.storage.downloadFile(file.objectKey), { name: `${file.id}/${file.originalName}` });
        await archive.finalize();
      } catch (error) {
        stream.destroy(error instanceof Error ? error : new Error('Archive generation failed'));
      }
    })();
    return stream;
  }
  async interpret(
    resultId: string,
    userId: number,
    role: 'wife' | 'husband',
  ): Promise<MedicalResult & { matchedFindings: ChecklistMatchedFinding[] }> {
    return this.dataSource.transaction(async (manager) => {
      const results = manager.getRepository(MedicalResult);
      const result = await results
        .createQueryBuilder('result')
        .setLock('pessimistic_write')
        .where('result.id = :id', { id: resultId })
        .getOne();
      if (!result) throw new NotFoundException('Result not found');
      if (result.supersededBy) throw new ConflictException('A superseded result version cannot be interpreted.');
      if (result.interpretationStatus !== 'pending') {
        throw new ConflictException('Only a pending result can be interpreted.');
      }

      const file = await manager
        .getRepository(MedicalFile)
        .createQueryBuilder('file')
        .setLock('pessimistic_write')
        .where('file.id = :id', { id: result.fileId })
        .getOne();
      if (!file) throw new NotFoundException('File not found');
      this.assertOwner(file, userId);

      const latest = await results
        .createQueryBuilder('result')
        .where('result.fileId = :fileId', { fileId: result.fileId })
        .orderBy('result.versionNumber', 'DESC')
        .getOne();
      if (!latest || latest.id !== result.id) {
        throw new ConflictException('Only the latest result version can be interpreted.');
      }

      const contents = await this.storage.downloadFile(file.objectKey);
      const callerRequirements = await this.requirements.find({
        where: [
          { active: true, patientApplicability: role },
          { active: true, patientApplicability: 'both' },
        ],
      });
      const proposal = await this.interpretation.proposeFile(
        contents,
        file.originalName,
        file.contentType,
        callerRequirements.map(({ id, name }) => ({ id, name })),
      );
      const allowedRequirementById = new Map(callerRequirements.map((requirement) => [requirement.id, requirement]));
      const spermogram = callerRequirements.find(({ name }) => name === 'Spermogram');
      const extractedFindings = (proposal.findings ?? []).map((finding) => {
        const requirementIds = (finding.requirementIds ?? []).filter((requirementId) => {
          const requirement = allowedRequirementById.get(requirementId);
          return requirement !== undefined && requirementMatchesFinding(finding.testName, requirement.name);
        });
        if (spermogram && requirementMatchesFinding(finding.testName, spermogram.name)) {
          requirementIds.push(spermogram.id);
        }
        return { ...finding, requirementIds: [...new Set(requirementIds)] };
      });
      result.testName = proposal.testName;
      result.resultDate = proposal.resultDate;
      result.collectionDate = proposal.collectionDate ?? null;
      result.issueDate = proposal.issueDate ?? null;
      result.summary = proposal.summary;
      result.extractedFindings =
        extractedFindings.length > 0
          ? extractedFindings
          : [
              {
                testName: proposal.testName,
                collectionDate: proposal.collectionDate ?? null,
                issueDate: proposal.issueDate ?? null,
                resultDate: proposal.resultDate,
                summary: proposal.summary,
                pageNumber: null,
                requirementIds: [],
              },
            ];
      result.interpretationStatus = 'proposed';
      result.modelVersion = this.interpretation.modelName;
      result.promptVersion = '3';
      result.schemaVersion = '2';
      result.requirements = [];
      const saved = await results.save(result);
      const matchedFindings = (saved.extractedFindings ?? []).flatMap((finding, findingIndex) => {
        return finding.requirementIds?.length
          ? [{ ...finding, requirementIds: finding.requirementIds, findingIndex }]
          : [];
      });
      return { ...saved, matchedFindings };
    });
  }
  confirm(id: string, input: ConfirmResultDto, userId: number, role: 'wife' | 'husband'): Promise<MedicalResult> {
    return this.linkResult(id, input, userId, role, false);
  }
  assign(id: string, requirementId: string, userId: number, role: 'wife' | 'husband'): Promise<MedicalResult> {
    return this.linkResult(id, { requirementIds: [requirementId] }, userId, role, true);
  }
  private async linkResult(
    id: string,
    input: ConfirmResultDto,
    userId: number,
    role: 'wife' | 'husband',
    manual: boolean,
  ): Promise<MedicalResult> {
    return this.dataSource.transaction(async (manager) => {
      const results = manager.getRepository(MedicalResult);
      const result = await results
        .createQueryBuilder('result')
        .setLock('pessimistic_write')
        .where('result.id = :id', { id })
        .getOne();
      if (!result) throw new NotFoundException('Result not found');
      const file = await manager.getRepository(MedicalFile).findOneBy({ id: result.fileId });
      if (!file) throw new NotFoundException('File not found');
      this.assertOwner(file, userId);
      if (result.supersededBy) throw new ForbiddenException('A superseded result version cannot be confirmed.');
      if (manual && result.interpretationStatus === 'confirmed') {
        const linked = await results.findOne({ where: { id }, relations: { requirements: true } });
        if (linked?.requirements.length === 1 && linked.requirements[0].id === input.requirementIds[0]) {
          return linked;
        }
      }
      if (result.interpretationStatus !== 'proposed' && !(manual && result.interpretationStatus === 'pending')) {
        throw new ConflictException({
          errorCode: 'RESULT_STATE_CONFLICT',
          message: 'The result is no longer available for assignment or confirmation.',
        });
      }
      if (!Array.isArray(input.requirementIds) || input.requirementIds.length === 0) {
        throw new BadRequestException('Select at least one checklist requirement before confirming the result.');
      }
      let findings: ExtractedFinding[] = input.extractedFindings ?? result.extractedFindings ?? [];
      if (manual) {
        // A manual choice links only the selected requirement. AI suggestions remain unconfirmed.
        findings = findings.map((finding) => ({ ...finding, requirementIds: [] }));
      } else if (findings.length === 0) {
        findings = [
          {
            testName: input.testName ?? result.testName,
            collectionDate: result.collectionDate,
            issueDate: result.issueDate,
            resultDate: input.resultDate ?? result.resultDate,
            summary: input.summary ?? result.summary,
            pageNumber: null,
          },
        ];
      }
      const requestedRequirementIds = [
        ...new Set([...input.requirementIds, ...findings.flatMap((finding) => finding.requirementIds ?? [])]),
      ];
      const requirements = await manager.getRepository(Requirement).findByIds(requestedRequirementIds);
      if (
        requirements.length !== requestedRequirementIds.length ||
        requirements.some(({ active }) => active === false)
      ) {
        throw new NotFoundException({
          errorCode: 'CHECKLIST_REQUIREMENT_NOT_FOUND',
          message: 'One or more active checklist requirements were not found.',
        });
      }
      if (
        requirements.some(
          (requirement) => requirement.patientApplicability !== 'both' && requirement.patientApplicability !== role,
        )
      ) {
        throw new ForbiddenException({
          errorCode: 'CHECKLIST_ROLE_MISMATCH',
          message: 'A result can only be linked to the authenticated user’s checklist.',
        });
      }
      const requirementById = new Map(requirements.map((requirement) => [requirement.id, requirement]));
      for (const finding of findings) {
        for (const requirementId of finding.requirementIds ?? []) {
          const requirement = requirementById.get(requirementId);
          if (!requirement || !requirementMatchesFinding(finding.testName, requirement.name)) {
            throw new BadRequestException({
              errorCode: 'CHECKLIST_FINDING_MISMATCH',
              message: 'A checklist requirement does not match its linked finding.',
            });
          }
        }
      }
      result.testName = input.testName ?? result.testName;
      result.resultDate = input.resultDate ?? result.resultDate;
      result.summary = input.summary ?? result.summary;
      result.normality = input.normality ?? result.normality;
      const requirementIdsByFinding = new Map<number, string[]>();
      findings.forEach((finding, index) => requirementIdsByFinding.set(index, finding.requirementIds ?? []));
      for (const requirementId of requestedRequirementIds) {
        if ([...requirementIdsByFinding.values()].some((ids) => ids.includes(requirementId))) continue;
        const requirement = requirementById.get(requirementId);
        const matchingIndex = findings.findIndex((finding) =>
          requirementMatchesFinding(finding.testName, requirement?.name ?? ''),
        );
        if (matchingIndex < 0) {
          if (manual) continue;
          throw new BadRequestException({
            errorCode: 'CHECKLIST_FINDING_MISMATCH',
            message: 'Every selected checklist requirement must be linked to a matching finding.',
          });
        }
        requirementIdsByFinding.get(matchingIndex)!.push(requirementId);
      }
      result.extractedFindings = findings.map((finding, index) => ({
        ...finding,
        requirementIds: [...new Set(requirementIdsByFinding.get(index) ?? [])],
      }));
      result.requirements = requirements;
      result.interpretationStatus = 'confirmed';
      const saved = await results.save(result);
      await this.checklist.applyConfirmedResult(manager, saved, requirements);
      return saved;
    });
  }
  async updateDate(
    id: string,
    input: UpdateResultDateDto,
    userId: number,
    role: 'wife' | 'husband',
  ): Promise<MedicalResult> {
    void role;
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.getRepository(MedicalResult).findOne({
        where: { id },
        relations: { requirements: true },
      });
      if (!result) throw new NotFoundException('Result not found');
      const file = await manager.getRepository(MedicalFile).findOneBy({ id: result.fileId });
      if (!file) throw new NotFoundException('File not found');
      this.assertOwner(file, userId);
      if (result.supersededBy) throw new ConflictException('A superseded result version cannot be changed.');
      if (result.interpretationStatus === 'pending')
        throw new ConflictException('Interpret the result before setting its date.');

      const findings = [...(result.extractedFindings ?? [])];
      const distinctDates = new Set(findings.map((finding) => finding.resultDate).filter(Boolean));
      if (distinctDates.size > 1 && !input.findingDates) {
        throw new BadRequestException('This result has finding-specific dates; provide findingDates explicitly.');
      }
      if (input.findingDates) {
        const seen = new Set<number>();
        for (const item of input.findingDates) {
          if (seen.has(item.findingIndex) || !findings[item.findingIndex])
            throw new BadRequestException('Each findingDates index must identify one finding exactly once.');
          seen.add(item.findingIndex);
          findings[item.findingIndex] = { ...findings[item.findingIndex], resultDate: item.resultDate };
        }
        result.extractedFindings = findings;
      } else if (findings.length > 0) {
        result.extractedFindings = findings.map((finding) => ({ ...finding, resultDate: input.resultDate }));
      }
      const effectiveFindingDates = findings.map((finding) => finding.resultDate).filter(Boolean);
      const commonDate = new Set(effectiveFindingDates).size <= 1 ? (effectiveFindingDates[0] ?? null) : null;
      result.resultDate = input.findingDates ? commonDate : input.resultDate;
      result.collectionDate = result.resultDate;
      result.issueDate = null;
      const saved = await manager.getRepository(MedicalResult).save(result);
      if (saved.interpretationStatus === 'confirmed') {
        await this.checklist.resetActiveProgressForResult(manager, saved.id);
        await this.checklist.applyConfirmedResult(manager, saved, saved.requirements ?? []);
      }
      return saved;
    });
  }
  private assertOwner(file: MedicalFile, userId: number): void {
    if (file.uploadedBy !== String(userId)) {
      throw new ForbiddenException('Only the user who uploaded this document can interpret or confirm it.');
    }
  }
}

function analysisTitle(file: MedicalFile): string {
  const names = new Set<string>();
  const results = [...(file.results ?? [])].sort((left, right) => right.versionNumber - left.versionNumber);
  for (const result of results) {
    const linkedNames = (result.requirements ?? []).map(({ name }) => name);
    if (linkedNames.some((name) => name?.trim())) {
      linkedNames.forEach((name) => addTitle(names, name));
      continue;
    }
    for (const finding of result.extractedFindings ?? []) addTitle(names, finding.testName);
    addTitle(names, result.testName);
  }
  if (names.size > 0) return [...names].join(', ');

  const fallback = file.originalName
    .replace(/\.[^.]+$/, '')
    .replace(/[._-]+/g, ' ')
    .trim();
  return fallback || 'Документ без распознанного названия';
}

function addTitle(names: Set<string>, value: string | null | undefined): void {
  const title = value?.trim();
  if (title) names.add(title);
}
