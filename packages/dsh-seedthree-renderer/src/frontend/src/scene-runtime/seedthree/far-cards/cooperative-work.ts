/** 同一像素算法由同步入口或可取消入口驱动，避免两套计算结果发生漂移。 */
export type CooperativeWork<T> = Generator<void, T, void>
export type BakeCheckpoint = (force?: boolean) => Promise<boolean>
export const PIXEL_BATCH_SIZE = 4096

export function runSyncWork<T>(work: CooperativeWork<T>): T {
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}

export async function runCooperativeWork<T>(
  work: CooperativeWork<T>,
  checkpoint: BakeCheckpoint,
): Promise<T | null> {
  let complete = false
  try {
    if (!(await checkpoint())) return null
    let step = work.next()
    while (!step.done) {
      if (!(await checkpoint())) return null
      step = work.next()
    }
    complete = true
    return (await checkpoint()) ? step.value : null
  } finally {
    // 当前生成器只持有私有 CPU 缓冲；取消时关闭迭代器并放开中间引用。
    if (!complete) work.return(undefined as T)
  }
}
