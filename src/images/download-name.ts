import { posix } from 'node:path';

export const UNNAMED_DOWNLOAD = '__unnamed__';

/** The name that a URL gives to the file behind it, if any. */
export function urlFileName(url: URL): string | undefined {
  try {return posix.basename(posix.join('/', decodeURIComponent(url.pathname))) || undefined;}
  catch {return undefined;}
}

/** The file name in a `Content-Disposition` header, without its directories. */
export function dispositionFileName(header: string | null | undefined): string | undefined {
  const match = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header ?? '');
  return posix.basename((match?.[1] ?? match?.[2] ?? '').trim()) || undefined;
}
