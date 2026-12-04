export interface ExtractedFinding {
  testName: string | null;
  collectionDate?: string | null;
  issueDate?: string | null;
  resultDate: string | null;
  summary: string | null;
  pageNumber: number | null;
  requirementIds?: string[];
}

export interface ChecklistMatchedFinding extends ExtractedFinding {
  findingIndex: number;
  requirementIds: string[];
}
