export function system32(name: string, env?: Record<string, string | undefined>): string;
export interface SearchOptions { env?: Record<string, string | undefined>; excluded?: string[]; exists?: (path: string) => boolean }
export function findOnPath(names: string[], options?: SearchOptions): string[];
export function pwshProgram(options?: SearchOptions): string;
