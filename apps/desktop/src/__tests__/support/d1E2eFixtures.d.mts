export interface D1E2eFixtures {
  dir: string;
  largeTextUri: string;
  emptyTextUri: string;
  peerTextUri: string;
  deletableTextUri: string;
  multiPageTiffUri: string;
  corruptMiddleTiffUri: string;
  largeMarkdownUri: string;
  overCapMarkdownUri: string;
  appendMarkdown(text: string): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  cleanup(): Promise<void>;
}

export function createD1E2eFixtures(): Promise<D1E2eFixtures>;
