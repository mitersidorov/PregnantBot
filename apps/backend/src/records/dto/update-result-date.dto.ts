import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsDateString, IsInt, IsOptional, Min, ValidateNested } from 'class-validator';

export class FindingDateDto {
  @ApiProperty({ minimum: 0 })
  @IsInt()
  @Min(0)
  findingIndex: number;

  @ApiProperty({ nullable: true, format: 'date' })
  @IsOptional()
  @IsDateString()
  resultDate: string | null;
}

export class UpdateResultDateDto {
  @ApiProperty({ nullable: true, format: 'date', description: 'Effective date; null clears the date.' })
  @IsOptional()
  @IsDateString()
  resultDate: string | null;

  @ApiPropertyOptional({ type: [FindingDateDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FindingDateDto)
  findingDates?: FindingDateDto[];
}
