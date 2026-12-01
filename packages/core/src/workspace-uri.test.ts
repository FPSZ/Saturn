import { describe, expect, it } from 'vitest';
import { normalizeFileUriForPlatform, sameWorkspaceRootUri } from './workspace-uri.js';

describe('workspace-uri', () => {
  describe('sameWorkspaceRootUri', () => {
    it('matches identical URIs', () => {
      expect(sameWorkspaceRootUri('file:///tmp/project', 'file:///tmp/project')).toBe(true);
    });

    it('matches Windows drive URI and WSL /mnt/<drive> equivalent', () => {
      expect(
        sameWorkspaceRootUri('file:///D:/projects/example-app', 'file:///mnt/d/projects/example-app'),
      ).toBe(true);
      expect(
        sameWorkspaceRootUri('file:///mnt/d/projects/example-app', 'file:///D:/projects/example-app'),
      ).toBe(true);
      expect(sameWorkspaceRootUri('file:///C:/Users/My%20App', 'file:///mnt/c/users/my%20app')).toBe(true);
      expect(sameWorkspaceRootUri('file:///D:/', 'file:///mnt/d')).toBe(true);
      expect(sameWorkspaceRootUri('file:///D%3A/projects/a', 'file:///mnt/d/projects/a')).toBe(true);
    });

    it('matches Windows drive URIs differing only in casing', () => {
      expect(sameWorkspaceRootUri('file:///D:/projects/example-app', 'file:///d:/Projects/example-app')).toBe(
        true,
      );
    });

    it('rejects different drives or paths', () => {
      expect(sameWorkspaceRootUri('file:///D:/projects/a', 'file:///mnt/d/projects/b')).toBe(false);
      expect(sameWorkspaceRootUri('file:///C:/projects/a', 'file:///mnt/d/projects/a')).toBe(false);
      expect(sameWorkspaceRootUri('file:///tmp/a', 'file:///tmp/b')).toBe(false);
    });

    it('keeps case-sensitive comparison for two POSIX /mnt paths', () => {
      expect(sameWorkspaceRootUri('file:///mnt/d/Foo', 'file:///mnt/d/foo')).toBe(false);
    });
  });

  describe('normalizeFileUriForPlatform', () => {
    it('converts Windows drive URI to WSL /mnt path on Linux', () => {
      expect(normalizeFileUriForPlatform('file:///D:/projects/example-app', 'linux')).toBe(
        'file:///mnt/d/projects/example-app',
      );
      expect(normalizeFileUriForPlatform('file:///C:/', 'linux')).toBe('file:///mnt/c');
    });

    it('converts WSL /mnt URI to Windows drive URI on win32', () => {
      expect(normalizeFileUriForPlatform('file:///mnt/d/projects/example-app', 'win32')).toBe(
        'file:///D:/projects/example-app',
      );
      expect(normalizeFileUriForPlatform('file:///mnt/d', 'win32')).toBe('file:///D:/');
    });

    it('leaves same-platform and native POSIX URIs unchanged', () => {
      expect(normalizeFileUriForPlatform('file:///D:/projects/a', 'win32')).toBe('file:///D:/projects/a');
      expect(normalizeFileUriForPlatform('file:///mnt/d/projects/a', 'linux')).toBe(
        'file:///mnt/d/projects/a',
      );
      expect(normalizeFileUriForPlatform('file:///home/user/proj', 'linux')).toBe('file:///home/user/proj');
    });
  });
});
