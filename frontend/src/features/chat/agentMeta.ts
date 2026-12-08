/* 代理路径 → 展示标签 / 角色色（消息流各投影共用）。namespace 段尾部的任务 id
   由后端清洗，此处兜底剥离；rubric 评审 hook 归一为「评审」。 */
const NS_TASK_ID_RE = /:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function agentMeta(path: string): { label: string; color: string } {
  if (path === 'root' || path === 'user') return { label: '主代理', color: 'var(--color-role-agent-main)' }
  const seg = (path.split('/').pop() ?? path).replace(NS_TASK_ID_RE, '')
  if (seg === 'rubric-grader') return { label: '评审', color: 'var(--color-role-agent-sub)' }
  return { label: `子代理 · ${seg}`, color: 'var(--color-role-agent-sub)' }
}
