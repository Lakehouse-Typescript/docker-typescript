/** A typed detail of a gRPC error. BuildKit clients use it to show more than the message. */
export type RpcDetail = Readonly<{ typeUrl: string; value: Buffer }>;
export type SourceRange = Readonly<{ start?: Readonly<{ line?: number; character?: number }>; end?: Readonly<{ line?: number; character?: number }> }>;

const details = new WeakMap<Error, readonly RpcDetail[]>();

export function errorDetails(error: unknown): readonly RpcDetail[] {
  return error instanceof Error ? details.get(error) ?? [] : [];
}

export function withErrorDetails<T>(error: T, added: readonly RpcDetail[]): T {
  if (error instanceof Error && added.length) {details.set(error, [...errorDetails(error), ...added]);}
  return error;
}

/** Points at lines of a build definition, which the client prints below the error. */
export function sourceDetail(info: Readonly<{ filename: string; data: Buffer; language?: string }>, ranges: readonly SourceRange[]): RpcDetail {
  return { typeUrl: 'github.com/moby/buildkit/errdefs.Source+json', value: Buffer.from(JSON.stringify({
    info: { filename: info.filename, data: info.data.toString('base64'), ...(info.language ? { language: info.language } : {}) }, ranges,
  })) };
}
