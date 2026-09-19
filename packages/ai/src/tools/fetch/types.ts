export interface FetchPageInput {
  url: string;
}

export interface FetchPageOutput {
  url: string;
  finalUrl: string;
  title: string;
  text: string;
  httpStatus: number;
  contentHash: string;
  retrievedAt: string;
}
