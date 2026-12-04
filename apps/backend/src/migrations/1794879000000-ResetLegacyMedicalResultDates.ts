import { MigrationInterface, QueryRunner } from 'typeorm';

/** Clears effective historical dates while retaining a reversible backup. */
export class ResetLegacyMedicalResultDates1794879000000 implements MigrationInterface {
  name = 'ResetLegacyMedicalResultDates1794879000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE medical_results ADD COLUMN collection_date DATE NULL');
    await queryRunner.query('ALTER TABLE medical_results ADD COLUMN issue_date DATE NULL');
    await queryRunner.query('ALTER TABLE medical_results ADD COLUMN legacy_result_date DATE NULL');
    await queryRunner.query('ALTER TABLE medical_results ADD COLUMN legacy_extracted_finding_dates JSON NULL');
    await queryRunner.query(`
      UPDATE medical_results
      SET legacy_result_date = result_date,
          legacy_extracted_finding_dates = CASE
            WHEN extracted_findings IS NULL THEN NULL
            ELSE JSON_EXTRACT(
              JSON_ARRAY(), '$'
            )
          END
      WHERE result_date IS NOT NULL OR extracted_findings IS NOT NULL
    `);
    const rows = await queryRunner.query(
      'SELECT id, extracted_findings AS findings FROM medical_results WHERE extracted_findings IS NOT NULL',
    );
    for (const row of rows as Array<{ id: string; findings: unknown }>) {
      const findings = typeof row.findings === 'string' ? JSON.parse(row.findings) : row.findings;
      if (!Array.isArray(findings)) continue;
      const dates = findings.map((finding) =>
        finding && typeof finding === 'object' ? ((finding as { resultDate?: string }).resultDate ?? null) : null,
      );
      await queryRunner.query('UPDATE medical_results SET legacy_extracted_finding_dates = ? WHERE id = ?', [
        JSON.stringify(dates),
        row.id,
      ]);
      const cleared = findings.map((finding) =>
        finding && typeof finding === 'object' ? { ...finding, resultDate: null } : finding,
      );
      await queryRunner.query('UPDATE medical_results SET extracted_findings = ?, result_date = NULL WHERE id = ?', [
        JSON.stringify(cleared),
        row.id,
      ]);
    }
    await queryRunner.query('UPDATE medical_results SET result_date = NULL WHERE legacy_result_date IS NOT NULL');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const rows = await queryRunner.query(
      'SELECT id, result_date, extracted_findings, legacy_result_date, legacy_extracted_finding_dates FROM medical_results',
    );
    for (const row of rows as Array<Record<string, unknown>>) {
      if (row.result_date == null && row.legacy_result_date != null) {
        await queryRunner.query('UPDATE medical_results SET result_date = ? WHERE id = ?', [
          row.legacy_result_date,
          row.id,
        ]);
      }
      if (row.legacy_extracted_finding_dates == null || row.extracted_findings == null) continue;
      const findings =
        typeof row.extracted_findings === 'string' ? JSON.parse(row.extracted_findings) : row.extracted_findings;
      const dates =
        typeof row.legacy_extracted_finding_dates === 'string'
          ? JSON.parse(row.legacy_extracted_finding_dates)
          : row.legacy_extracted_finding_dates;
      if (!Array.isArray(findings) || !Array.isArray(dates)) continue;
      const restored = findings.map((finding, index) =>
        finding && typeof finding === 'object' && (finding as { resultDate?: string | null }).resultDate == null
          ? { ...finding, resultDate: dates[index] ?? null }
          : finding,
      );
      await queryRunner.query('UPDATE medical_results SET extracted_findings = ? WHERE id = ?', [
        JSON.stringify(restored),
        row.id,
      ]);
    }
    await queryRunner.query('ALTER TABLE medical_results DROP COLUMN legacy_extracted_finding_dates');
    await queryRunner.query('ALTER TABLE medical_results DROP COLUMN legacy_result_date');
    await queryRunner.query('ALTER TABLE medical_results DROP COLUMN issue_date');
    await queryRunner.query('ALTER TABLE medical_results DROP COLUMN collection_date');
  }
}
