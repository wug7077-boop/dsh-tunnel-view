/**
 * API 超时分级常量（单一权威源）。
 *
 * 背景：`client.ts` 的 axios 全局超时是 10s（普通接口够用），但**重型读接口**——MB 级响应或
 * 全表聚合（GET /tags 约 1.17MB、GET /models 约 1.4MB、元模型全量实例约 1MB）——在并发或
 * 慢链路下实测可劣化到 8s+（现场读数见
 * docs/归档/evidence/2026-09-19-weak-client-mesh-queue.md RN-1；运维页 docker 部署同型修复见
 * docs/插件化方案/DSH-插件开发记录表.md 滚动调整⑭）⇒ 共用 10s 会被误判成失败、且失败面是
 * 「未捕获异常 + 空白页」，用户看不到原因。
 *
 * 分级方式：**在调用点显式携带**（不抬高全局默认，普通接口仍按 10s 快速失败）。
 * 本常量放在独立模块而非 `client.ts`：`@shared/api/client` 被大量测试替身 mock，
 * 常量若挂在 client 上会让这些替身缺导出、在断言之外冒出未处理拒绝。
 */
export const HEAVY_READ_TIMEOUT_MS = 30_000
