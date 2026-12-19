export async function settleBeforeTimeout<T>(operation: Promise<T>, milliseconds: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<null>((resolve) => {timer = setTimeout(() => resolve(null), milliseconds);}),
    ]);
  } finally {
    if (timer) {clearTimeout(timer);}
  }
}
