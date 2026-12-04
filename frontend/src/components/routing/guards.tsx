/* 路由守卫 —— 登录态（RequireAuth）与管理员角色（RequireManager）。
   身份唯一真相 = userStore（/auth/me 探测）；guest 回登录页（记录来路），
   非管理员进管理/编辑路由回 /agents（对应后端 401/403 的前端镜像）。 */
import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { Result } from 'antd'
import type { ReactNode } from 'react'
import { PageLoading } from '@/components/feedback/states'
import { useCurrentUser } from '@/store/userStore'
import { IS_APP } from '@/lib/appEnv'

export function RequireAuth({ children }: { children?: ReactNode }): ReactNode {
  const { status } = useCurrentUser()
  const location = useLocation()
  if (status === 'loading') return <PageLoading />
  if (status === 'guest') {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
  }
  return children ?? <Outlet />
}

export function RequireManager({ children }: { children?: ReactNode }): ReactNode {
  const user = useCurrentUser((s) => s.user)
  if (!user) return <Navigate to="/login" replace />
  if (!user.is_manager) return <Navigate to="/agents" replace />
  return children ?? <Outlet />
}

/** App 壳守卫：App 端（ArkWeb）不提供智能体编辑能力——任意角色一律拦截
 *  （入口按钮已在列表页隐藏，此处兜底 URL 直达）；管理面请在浏览器打开
 *  本平台完成。 */
export function BlockInApp({ children }: { children?: ReactNode }): ReactNode {
  if (IS_APP) {
    return (
      <Result
        status="info"
        title="App 端不支持编辑智能体"
        subTitle="智能体的搭建与配置请在浏览器（桌面/Web）中打开本平台完成；App 端专注会话使用。"
      />
    )
  }
  return children ?? <Outlet />
}
