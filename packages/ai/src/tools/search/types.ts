export interface WebSearchInput {
  query: string;
  maxResults?: number;
  language?: string;
}

export interface SearchResult {
  url: string;
  title: string;
  snippet: string;
  rank: number;
  provider: 'searxng';
  retrievedAt: string;
}

export interface WebSearchOutput {
  results: SearchResult[];
}
