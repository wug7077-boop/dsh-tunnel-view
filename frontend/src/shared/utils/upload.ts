/**
 * 带进度上报的预签名直传（XMLHttpRequest PUT）。
 * 背景：浏览器 fetch 的 PUT 不上报上传进度事件，唯一能拿到**字节级上传进度**的是
 * XMLHttpRequest 的 xhr.upload.onprogress（upload 阶段）。用于 MinIO 预签名直传链路
 * （presign → 直传 → confirm），替换 models/meta-model 三个上传页里的 fetch PUT。
 * 取消语义：传入 signal（AbortController），abort → xhr.abort() → 以 AbortError reject，
 * 调用方 catch 里按 err.name === 'AbortError' 区分「用户取消」与真实错误。
 */

export interface UploadFileOptions {
  /** Content-Type（预签名直传 MinIO 常为 model/gltf-binary；缺省不设置） */
  contentType?: string
  /** 上传进度回调（0-100 整数百分比；lengthComputable 时触发） */
  onProgress?: (percent: number) => void
  /** 取消信号：abort 时中止上传并以 AbortError reject */
  signal?: AbortSignal
}

/** 用 XMLHttpRequest 直传 file 到 url，进度经 onProgress 上报；成功 resolve，失败/取消 reject */
export function uploadFileWithProgress(
  file: File,
  url: string,
  options: UploadFileOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException('上传已取消', 'AbortError'))
      return
    }
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    if (options.contentType) xhr.setRequestHeader('Content-Type', options.contentType)
    xhr.upload.onprogress = (e: ProgressEvent) => {
      // e.lengthComputable 为 false 时（如某些 chunked 场景）无法算百分比，跳过上报
      if (e.lengthComputable && options.onProgress) {
        options.onProgress(Math.round((e.loaded / e.total) * 100))
      }
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(new Error(`上传失败（HTTP ${xhr.status}）`))
    }
    xhr.onerror = () => reject(new Error('上传失败（网络错误）'))
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'))
    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(file)
  })
}
