export function realOrNull(p: string): string | null;
export function projectTop(root: string): string;
export function controlRootsAt(top: string): string[];
export function controlRoots(root: string): string[];
export function isControlAt(roots: readonly string[], abs: string): boolean;
export function isControlPath(root: string, abs: string): boolean;
export function insideTop(top: string, abs: string): boolean;
