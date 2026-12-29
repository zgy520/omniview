export interface RustContractBridge {
  fixtures: Record<string, string>;
  request(command: string, args: unknown): Promise<unknown>;
  editorFrame(command: string, data: Uint8Array): Promise<ArrayBuffer>;
  close(): Promise<void>;
}

export function startRustContractBridge(target?: 'core' | 'desktop'): Promise<RustContractBridge>;
