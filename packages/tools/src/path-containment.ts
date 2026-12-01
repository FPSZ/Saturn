import path from 'node:path';

/** Returns the relative path, including an empty string for the root itself. */
export function relativePathWithin(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`))
    return undefined;
  return relative;
}

export function isContainedPath(root: string, target: string): boolean {
  return relativePathWithin(root, target) !== undefined;
}
